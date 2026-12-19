import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export interface Policy {
  /** The worktree. */
  root: string;
  /** Folders (or files) below the root that may be edited, e.g. `target/certificates/`. */
  editable: readonly string[];
  /** The exact commands that may run, e.g. `npm test`. */
  commands: readonly string[];
  /** Files or folders below the root that may not be edited even inside an editable folder. Compared without regard to case. */
  locked?: readonly string[];
}

export type Decision = { behavior: "allow" } | { behavior: "deny"; message: string };

export interface HooksConfigOptions {
  /** Holds the policy and the hooks file. Outside the worktree. */
  dir: string;
  policy: Policy;
  /** One JSON line is appended for every request. Outside the worktree. */
  logFile: string;
}

export interface HookRun {
  /** What the hook read on stdin. */
  input: string;
  policyFile: string;
  logFile: string;
  now?: () => number;
}

export interface HookResult {
  /** What the hook prints: nothing when it leaves the call to Tirion's own rules. */
  output: string;
  /** 2 when not even the event could be told: Tirion treats it as a refusal at both events. */
  exitCode: 0 | 2;
}

type Input = Record<string, unknown>;
type HookEvent = "PreToolUse" | "PermissionRequest";

const APPROVE_FILE = fileURLToPath(import.meta.url);
const POLICY_NAME = "approve-policy.json";
const HOOKS_NAME = "hooks.json";
// Tirion runs only one of two events registered under the same id, so each event has its own.
const HOOK_IDS: Record<HookEvent, string> = {
  PreToolUse: "nightferry-approve-pretooluse",
  PermissionRequest: "nightferry-approve-permissionrequest",
};
const LOGGED_COMMAND = 400;
const FORBIDDEN_NAMES = new Set(["package.json", "vitest.config.ts", "tsconfig.json", "sonar-project.properties"]);
const FORBIDDEN_FOLDERS = new Set([".git", ".github"]);
const PATCH_PATH =
  /^(?:\*\*\* (?:Update File|Add File|Delete File|Move to): |\+\+\+ b\/|--- a\/|rename (?:from|to) )(.+)$/;
const PIPE_SUFFIX = / \| (?:tail|head) -\d+$/;
const ARGUMENTS = /^[A-Za-z0-9 ._/-]*$/;
const SAFE_IN_SHELL = /^[A-Za-z0-9 ._/-]+$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const EDITING_TOOL = /edit|write|patch|create|delete|move|rename|insert|replace|notebook/i;
const TODO_TOOL = /^todo_?(?:write|read)$/i;

const isRecord = (value: unknown): value is Input =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const hasDotDot = (path: string): boolean => path.split("/").includes("..");

const insideOrSame = (path: string, folder: string): boolean => path === folder || path.startsWith(folder + sep);

function allowedText(policy: Policy): string {
  const commands = policy.commands.map((command) => `"${command}"`).join(" or ");
  const locked = policy.locked?.length ? `${policy.locked.join(", ")}, ` : "";
  return (
    `Allowed: edits only inside ${policy.editable.join(", ")}, never ${locked}.git, .github, .env*, sonar-project.properties, ` +
    `package.json, vitest.config.ts or tsconfig.json, and no path with "..". Shell commands only as ${commands}, ` +
    `joined with &&, each optionally followed by arguments of letters, digits, spaces and . _ / - (no ".."), then 2>&1 ` +
    `and | tail -N or | head -N, after an optional cd into ${policy.root}. No quotes, $, backticks, ;, other pipes or ` +
    `redirections. A network request is judged as a shell command when it carries one, and refused without one.`
  );
}

function deny(reason: string, policy?: Policy): Decision {
  return { behavior: "deny", message: policy ? `${reason}. ${allowedText(policy)}` : reason };
}

const ALLOW: Decision = { behavior: "allow" };

function validPrefix(prefix: unknown): boolean {
  if (typeof prefix !== "string" || prefix === "" || isAbsolute(prefix) || prefix.includes("\0")) return false;
  return !hasDotDot(prefix) && prefix.split("/").some((part) => part !== "" && part !== ".");
}

/** Why no request can be judged under this policy; undefined when it is usable. */
export function policyProblem(policy: unknown): string | undefined {
  if (!isRecord(policy)) return "the policy is not an object";
  const { root, editable, commands, locked } = policy;
  if (typeof root !== "string" || !isAbsolute(root)) return "the policy root is not an absolute path";
  if (!Array.isArray(editable) || !editable.every(validPrefix)) return "the policy's editable list holds something that is not a folder below the root";
  if (locked !== undefined && (!Array.isArray(locked) || !locked.every(validPrefix))) {
    return "the policy's locked list holds something that is not a file or folder below the root";
  }
  if (!Array.isArray(commands) || !commands.every((command) => typeof command === "string" && command !== "")) {
    return "the policy's commands are not a list of non-empty text";
  }
  return undefined;
}

/**
 * The real path of `path`, symlinks resolved, even when the file or its folders do not exist yet.
 * A symlink that points nowhere is refused: writing through it would create a file where it points.
 */
function realish(path: string): string {
  const missing: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(realpathSync(current), ...missing.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    if (existsAsLink(current)) throw new Error(`${current} is a symlink that points nowhere`);
    const parent = dirname(current);
    if (parent === current) throw new Error(`nothing of ${path} exists`);
    missing.push(basename(current));
    current = parent;
  }
}

function existsAsLink(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** The name that makes a path the judge's: undefined when the path is an ordinary one. */
export function forbiddenPart(relativePath: string): string | undefined {
  const parts = relativePath.split("/").map((part) => part.toLowerCase());
  const last = parts[parts.length - 1] ?? "";
  if (FORBIDDEN_NAMES.has(last)) return last;
  return parts.find((part) => FORBIDDEN_FOLDERS.has(part) || part.startsWith(".env"));
}

function namedPaths(input: Input): string[] | string {
  const paths: string[] = [];
  for (const key of ["path", "file_path", "notebook_path"]) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value === "") return `${key} is not a path`;
    paths.push(value);
  }
  for (const value of Object.values(input)) {
    if (typeof value !== "string") continue;
    for (const line of value.split(/\r?\n/)) {
      const named = PATCH_PATH.exec(line)?.[1];
      // A diff may follow the name with a tab and a timestamp.
      if (named !== undefined) paths.push(named.split("\t")[0] ?? "");
    }
  }
  return paths;
}

interface Ground {
  realRoot: string;
  folders: string[];
  /** Lower-cased, as written below the root. */
  lockedWritten: string[];
  /** Lower-cased, symlinks resolved. */
  lockedReal: string[];
}

function ground(policy: Policy): Ground {
  const realRoot = realish(policy.root);
  const folders: string[] = [];
  for (const prefix of policy.editable) {
    const folder = realish(join(realRoot, prefix));
    if (folder !== realRoot && folder.startsWith(realRoot + sep)) folders.push(folder);
  }
  const locked = policy.locked ?? [];
  return {
    realRoot,
    folders,
    lockedWritten: locked.map((entry) => resolve(policy.root, entry).toLowerCase()),
    lockedReal: locked.map((entry) => realish(join(realRoot, entry)).toLowerCase()),
  };
}

// File names ignore case on macOS, so `Writers.ts` is `writers.ts`.
const isLocked = (path: string, locked: readonly string[]): boolean => {
  const key = path.toLowerCase();
  return locked.some((entry) => insideOrSame(key, entry));
};

/** Why this path may not be edited; undefined when it may. */
function pathProblem(path: string, policy: Policy, g: Ground): string | undefined {
  if (path === "" || path.includes("\0")) return "an edit names an empty path or one with a NUL";
  if (hasDotDot(path)) return `${path} contains ".."`;
  const written = resolve(policy.root, path);
  if (isLocked(written, g.lockedWritten)) return `${path} is locked and may not be edited`;
  const lexical = relative(policy.root, written);
  const lexicalName = lexical.startsWith("..") ? undefined : forbiddenPart(lexical);
  if (lexicalName) return `${path} is ${lexicalName}, which the code under judgement must not change`;
  const real = realish(resolve(policy.root, path));
  if (!real.startsWith(g.realRoot + sep)) return `${path} is outside the worktree`;
  if (isLocked(real, g.lockedReal)) return `${path} is locked and may not be edited`;
  const forbidden = forbiddenPart(relative(g.realRoot, real).split(sep).join("/"));
  if (forbidden) return `${path} is ${forbidden}, which the code under judgement must not change`;
  if (!g.folders.some((folder) => insideOrSame(real, folder))) return `${path} is not in an editable folder`;
  return undefined;
}

function decideEdit(input: Input, policy: Policy): Decision {
  const paths = namedPaths(input);
  if (typeof paths === "string") return deny(`the edit request is unreadable: ${paths}`, policy);
  if (paths.length === 0) return deny("the edit request names no path", policy);
  const g = ground(policy);
  for (const path of paths) {
    const problem = pathProblem(path, policy, g);
    if (problem) return deny(problem, policy);
  }
  return ALLOW;
}

function stripSpaces(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === " ") start += 1;
  while (end > start && text[end - 1] === " ") end -= 1;
  return text.slice(start, end);
}

function isCdIntoRoot(part: string, policy: Policy): boolean {
  if (!part.startsWith("cd ") || !SAFE_IN_SHELL.test(policy.root)) return false;
  let target = stripSpaces(part.slice(3));
  while (target.endsWith("/")) target = target.slice(0, -1);
  return target === policy.root || target === realish(policy.root);
}

/** Why this one command is refused; undefined when it is one of the commands, with harmless arguments. */
function partProblem(part: string, policy: Policy): string | undefined {
  let body = part.replace(PIPE_SUFFIX, "");
  if (body.endsWith(" 2>&1")) body = body.slice(0, -" 2>&1".length);
  const command = policy.commands.find((candidate) => body === candidate || body.startsWith(`${candidate} `));
  if (command === undefined) return `"${part}" is not one of the allowed commands`;
  const args = body.slice(command.length);
  if (!ARGUMENTS.test(args)) return `the arguments of "${part}" use characters that are not allowed`;
  if (args.includes("..")) return `the arguments of "${part}" contain ".."`;
  return undefined;
}

function decideCommand(input: Input, policy: Policy): Decision {
  const command = input["command"];
  if (typeof command !== "string") return deny("the shell request has no command", policy);
  if (CONTROL.test(command)) return deny("the command contains a newline or another control character", policy);
  const parts = command.split("&&").map(stripSpaces);
  const first = parts[0] ?? "";
  if (first.startsWith("cd ")) {
    if (parts.length < 2 || !isCdIntoRoot(first, policy)) return deny(`"${first}" is not a cd into the worktree followed by a command`, policy);
    parts.shift();
  }
  if (parts.length === 0 || parts.some((part) => part === "")) return deny("the command is empty or has an empty part", policy);
  for (const part of parts) {
    const problem = partProblem(part, policy);
    if (problem) return deny(problem, policy);
  }
  return ALLOW;
}

export function decide(request: unknown, policy: Policy): Decision {
  const unusable = policyProblem(policy);
  if (unusable) return deny(`nothing is allowed: ${unusable}`);
  try {
    realpathSync(policy.root);
    if (!isRecord(request)) return deny("the request is unreadable", policy);
    const { capability, tool_input: input } = request;
    if (capability !== "edit" && capability !== "shell" && capability !== "network") return deny(`unknown capability ${JSON.stringify(capability)}`, policy);
    if (!isRecord(input)) return deny("the request has no tool_input", policy);
    if (capability === "edit") return decideEdit(input, policy);
    // Which hosts a command may reach is decided by Tirion's --allow-network, not here.
    if (capability === "network" && typeof input["command"] !== "string") {
      return deny("a network request is allowed only for one of the allowed shell commands, and this one names no command", policy);
    }
    return decideCommand(input, policy);
  } catch (error) {
    return deny(`the request could not be judged: ${message(error)}`, policy);
  }
}

const isEditingTool = (name: unknown): boolean => typeof name === "string" && !TODO_TOOL.test(name) && EDITING_TOOL.test(name);

/** An old-style request that carries a capability but no event name is a PermissionRequest. */
function eventOf(request: unknown): HookEvent | undefined {
  if (!isRecord(request)) return undefined;
  const name = request["hook_event_name"];
  if (name === "PreToolUse" || name === "PermissionRequest") return name;
  return name === undefined && typeof request["capability"] === "string" ? "PermissionRequest" : undefined;
}

/**
 * What a tool call before it runs may do: a deny, an allow for an edit that passed, or undefined for a tool that
 * changes no files, which is left to Tirion's own rules.
 * A shell command inside the sandbox can still write anywhere in the worktree; the crew checks the changed files before anything is pushed.
 */
function decideToolCall(request: Input, policy: Policy): Decision | undefined {
  const unusable = policyProblem(policy);
  if (unusable) return deny(`nothing is allowed: ${unusable}`);
  const tool = request["tool_name"];
  if (typeof tool !== "string") return deny("the tool call names no tool", policy);
  if (!isEditingTool(tool)) return undefined;
  return decide({ capability: "edit", tool_input: request["tool_input"] }, policy);
}

const answer = (decision: Decision) => ({
  hookSpecificOutput: { hookEventName: "PermissionRequest", decision },
});

function printed(event: HookEvent | undefined, decision: Decision | undefined): string {
  if (event === "PreToolUse") {
    if (decision?.behavior !== "deny") return "";
    const reason = decision.message;
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    });
  }
  return JSON.stringify(answer(decision ?? deny("no decision was reached")));
}

function logEntry(event: HookEvent | undefined, request: unknown, decision: Decision | undefined, at: number): Record<string, unknown> {
  const entry: Record<string, unknown> = { at: new Date(at).toISOString(), event: event ?? "unknown" };
  if (isRecord(request)) {
    entry["capability"] = request["capability"];
    entry["tool_name"] = request["tool_name"];
    const input = request["tool_input"];
    const isEdit = request["capability"] === "edit" || (event === "PreToolUse" && isEditingTool(request["tool_name"]));
    if (isRecord(input) && typeof input["command"] === "string") entry["command"] = input["command"].slice(0, LOGGED_COMMAND);
    else if (isRecord(input) && isEdit) {
      const paths = namedPaths(input);
      entry["paths"] = typeof paths === "string" ? [] : paths;
    }
  }
  if (decision) {
    entry["behavior"] = decision.behavior;
    if (decision.behavior === "deny") entry["message"] = decision.message;
  }
  return entry;
}

/** The whole hook: what it prints for what it read. Whatever goes wrong, the answer is a denial. */
export function judgeHook(run: HookRun): HookResult {
  let request: unknown;
  let event: HookEvent | undefined;
  let decision: Decision | undefined;
  try {
    request = JSON.parse(run.input);
    event = eventOf(request);
    if (event === undefined) {
      decision = deny("the request is unreadable or names an event this hook does not handle");
    } else {
      const policy = JSON.parse(readFileSync(run.policyFile, "utf8")) as Policy;
      decision = event === "PreToolUse" ? decideToolCall(request as Input, policy) : decide(request, policy);
    }
  } catch (error) {
    decision = deny(`the request could not be judged: ${message(error)}`);
  }
  try {
    appendFileSync(run.logFile, `${JSON.stringify(logEntry(event, request, decision, (run.now ?? Date.now)()))}\n`);
  } catch (error) {
    decision = deny(`the log could not be written (${message(error)}), so nothing is allowed`);
  }
  return { output: printed(event, decision), exitCode: event === undefined ? 2 : 0 };
}

export function runHook(run: HookRun): string {
  return judgeHook(run).output;
}

const quote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

const isInside = (path: string, root: string): boolean => insideOrSame(realish(resolve(path)), realish(root));

export function writeHooksConfig(options: HooksConfigOptions): string {
  const { policy } = options;
  const unusable = policyProblem(policy);
  if (unusable) throw new Error(`the policy cannot be used: ${unusable}`);
  const dir = resolve(options.dir);
  const logFile = resolve(options.logFile);
  if (isInside(dir, policy.root) || isInside(logFile, policy.root)) {
    throw new Error("the hooks folder and the log file must be outside the worktree, or committing the work would pick them up");
  }
  mkdirSync(dir, { recursive: true });
  mkdirSync(dirname(logFile), { recursive: true });
  const policyFile = join(dir, POLICY_NAME);
  writeFileSync(policyFile, JSON.stringify(policy, null, 2));
  const command = [process.execPath, APPROVE_FILE, policyFile, logFile].map(quote).join(" ");
  const hooksFile = join(dir, HOOKS_NAME);
  const registered = (event: HookEvent) => [{ hooks: [{ id: HOOK_IDS[event], shell: "bash", command }] }];
  const config = { hooks: { PreToolUse: registered("PreToolUse"), PermissionRequest: registered("PermissionRequest") } };
  writeFileSync(hooksFile, JSON.stringify(config, null, 2));
  return hooksFile;
}

function isMain(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(APPROVE_FILE);
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const [policyFile = "", logFile = ""] = process.argv.slice(2);
  let input = "";
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    input = Buffer.concat(chunks).toString("utf8");
  } catch {
    // An unreadable request is judged as the empty one: denied.
  }
  const { output, exitCode } = judgeHook({ input, policyFile, logFile });
  if (output !== "") process.stdout.write(`${output}\n`);
  process.exitCode = exitCode;
}

if (isMain()) await main();
