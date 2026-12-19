import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIXTURE_GIT_ENV } from "../git-env.ts";

const dirs: string[] = [];
const children: ChildProcess[] = [];
const fakes: { command: string; pid: string }[] = [];
let sessions = 0;

/** A Tirion session id that no other run or test shares, so a leftover process of one is never taken for another's. */
export function sessionId(label = "unit"): string {
  sessions += 1;
  return `${label}-${process.pid}-${Date.now().toString(36)}-${sessions}`;
}

export const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "nightferry-crew-")));
  dirs.push(dir);
  return dir;
}

function killGroup(pid: number): void {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // not a group leader, or already ended
    }
  }
}

/** True only when the process with this pid is running this very fake program, not a program that got the pid later. */
function runsFake(pid: number, command: string): boolean {
  try {
    const args = execFileSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return args.split(/\s+/).includes(command);
  } catch {
    return false;
  }
}

/** Stops the fakes that started, whoever started them, by the pid each wrote down; nothing else is touched. */
function stopFakes(): void {
  for (const fake of fakes.splice(0)) {
    let pid = 0;
    try {
      pid = Number(readFileSync(fake.pid, "utf8"));
    } catch {
      continue;
    }
    if (Number.isInteger(pid) && pid > 1 && runsFake(pid, fake.command)) killGroup(pid);
  }
}

/** Kills what is left running, fakes that no test spawned itself included, and removes every temp folder. Call from `afterEach`. */
export function cleanUp(): void {
  for (const child of children.splice(0)) {
    if (child.pid !== undefined) killGroup(child.pid);
  }
  stopFakes();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function track(child: ChildProcess): void {
  children.push(child);
}

export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Waits for a file to appear; `abandon` can give up early with a reason. */
export async function waitForFile(file: string, abandon: () => string | undefined = () => undefined): Promise<void> {
  while (!existsSync(file)) {
    const why = abandon();
    if (why) throw new Error(why);
    await tick();
  }
}

export interface Sleeper {
  pid: number;
  /** Resolves with the signal that ended it. */
  exited: Promise<NodeJS.Signals | null>;
}

/** An idle program in a process group of its own, standing in for a Tirion that is still working. `args` show in the process list. */
export function spawnSleeper(args: string[] = []): Sleeper {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", ...args], { detached: true, stdio: "ignore" });
  track(child);
  const exited = new Promise<NodeJS.Signals | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (_code, signal) => resolve(signal));
  });
  return { pid: child.pid as number, exited };
}

function script(file: string, source: string): string {
  writeFileSync(file, `#!${process.execPath}\n${source}`);
  chmodSync(file, 0o755);
  return file;
}

export interface TirionStep {
  do?: "complete" | "drop" | "silent" | "garbage" | "hang" | "forever";
  /** Written into the working directory. */
  file?: string;
  /** More files to write there, with what they hold. */
  files?: Record<string, string>;
  /** `final_text`; null writes null. */
  text?: string | null;
  status?: string;
  code?: number;
  /** Printed before it ends. */
  stderr?: string;
}

export interface TirionCall {
  args: string[];
  cwd: string;
  profile: string | null;
  prompt: string;
  resultExisted: boolean;
  /** The names in its environment. */
  env: string[];
}

export interface FakeTirion {
  command: string;
  env: NodeJS.ProcessEnv;
  /** Each start of the program plays the next step; with none left it completes. */
  script(steps: TirionStep[]): void;
  calls(): TirionCall[];
  /** Written when a "hang" or "forever" step has started. */
  started: string;
  /** Create it to let a "hang" step finish. */
  release: string;
  /** Holds the pid of the latest start of the program. */
  pid: string;
}

/** A hanging fake gives up after this long even if nothing ever tells it to stop. */
const FAKE_LIFETIME_MS = 20_000;

const TIRION_SOURCE = `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("tirion 1\\n");
  process.exit(0);
}
const flag = (name) => args[args.indexOf(name) + 1];
const statePath = process.env.TIRION_FAKE_STATE;
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
fs.writeFileSync(statePath + ".pid", String(process.pid));
const step = state.steps.shift() || { do: "complete" };
const resultFile = flag("--result-file");
state.calls.push({
  args,
  cwd: process.cwd(),
  profile: process.env.TIRION_BUILD_PROVIDER_PROFILE || null,
  prompt: fs.readFileSync(flag("--prompt").slice(1), "utf8"),
  resultExisted: fs.existsSync(resultFile),
  env: Object.keys(process.env),
});
fs.writeFileSync(statePath, JSON.stringify(state));
const folder = path.dirname(statePath);
const deadline = Date.now() + ${FAKE_LIFETIME_MS};
const waitFor = async (file) => {
  while (!fs.existsSync(file)) {
    if (!fs.existsSync(folder) || Date.now() > deadline) process.exit(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
(async () => {
  const kind = step.do || "complete";
  if (step.stderr) process.stderr.write(step.stderr);
  if (kind === "drop") {
    process.stderr.write("error: provider stream failed: connection reset\\n");
    process.exit(1);
  }
  if (kind === "forever") {
    fs.writeFileSync(statePath + ".started", "1");
    await waitFor(statePath + ".never");
  }
  if (kind === "hang") {
    fs.writeFileSync(statePath + ".started", "1");
    await waitFor(statePath + ".release");
  }
  for (const [file, text] of Object.entries(step.files || {})) {
    fs.mkdirSync(path.dirname(path.join(process.cwd(), file)), { recursive: true });
    fs.writeFileSync(path.join(process.cwd(), file), text);
  }
  if (step.file) fs.writeFileSync(path.join(process.cwd(), step.file), "work of " + flag("--session-id"));
  if (kind === "garbage") {
    fs.writeFileSync(resultFile, "{not json");
  } else if (kind !== "silent") {
    fs.writeFileSync(resultFile, JSON.stringify({
      outcome: { status: step.status || "completed" },
      final_text: step.text === undefined ? "all done" : step.text,
    }));
  }
  process.exit(step.code || 0);
})();
`;

export function makeFakeTirion(dir: string): FakeTirion {
  const state = join(dir, "tirion-state.json");
  const release = `${state}.release`;
  const command = script(join(dir, "tirion"), TIRION_SOURCE);
  fakes.push({ command, pid: `${state}.pid` });
  const write = (steps: TirionStep[], calls: TirionCall[]) => writeFileSync(state, JSON.stringify({ steps, calls }));
  write([], []);
  return {
    command,
    env: { TIRION_FAKE_STATE: state, TIRION_BUILD_PROVIDER_PROFILE: "profile-under-test" },
    script: (steps) => write(steps, JSON.parse(readFileSync(state, "utf8")).calls),
    calls: () => JSON.parse(readFileSync(state, "utf8")).calls,
    started: `${state}.started`,
    release,
    pid: `${state}.pid`,
  };
}

export interface GhPr {
  number: number;
  head: string;
  state: string;
  headRefOid: string;
}

/** What one call of a verb does instead of its normal answer; an empty step lets the call through. */
export interface GhStep {
  /** Fails with this message. */
  fail?: string;
  /** Never answers, so that the caller's timeout kills it. */
  hang?: boolean;
  /** `pr create` creates the pull request, `pr merge` merges it, before failing or hanging. */
  effect?: boolean;
  /** The head the pull request has from now on. */
  head?: string;
}

export interface GhState {
  prs: GhPr[];
  /** The steps each verb (`list`, `view`, `create`, `merge`) plays on its next calls. */
  plan?: Record<string, GhStep[]>;
  calls: string[][];
  /** The head a pull request created by the fake starts with. */
  headSha: string;
  /** A bare repository whose branches say where open pull requests are, instead of `headSha`. */
  remote?: string;
  /** `pr create` creates the pull request and then fails, as if killed before noticing. */
  createFails?: boolean;
  /** `pr create` fails without creating anything. */
  createNoop?: boolean;
  /** The branch moves to this sha just before `pr merge` looks at it. */
  moveHeadOnMerge?: string;
  /** `pr merge` exits 0 without merging. */
  mergeIsNoop?: boolean;
  failList?: boolean;
  garbage?: boolean;
}

export interface FakeGh {
  command: string;
  env: NodeJS.ProcessEnv;
  state(): GhState;
  update(patch: Partial<GhState>): void;
  merges(): string[][];
  /** Written when a "hang" step has had its effect and hangs. */
  hung: string;
}

const GH_SOURCE = `
const fs = require("node:fs");
const args = process.argv.slice(2);
const statePath = process.env.GH_FAKE_STATE;
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
state.calls.push(args);
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const flag = (name) => args[args.indexOf(name) + 1];
const answer = (value) => {
  save();
  process.stdout.write(state.garbage ? "not json" : JSON.stringify(value));
  process.exit(0);
};
const fail = (message) => {
  save();
  process.stderr.write(message + "\\n");
  process.exit(1);
};
if (args[0] === "--version") {
  process.stdout.write("gh version 2\\n");
  process.exit(0);
}
const verb = args[1];
const headOf = (branch) => state.remote
  ? require("node:child_process").execFileSync("git", ["rev-parse", "refs/heads/" + branch], { cwd: state.remote, encoding: "utf8" }).trim()
  : state.headSha;
if (state.remote) for (const pr of state.prs) if (pr.state === "OPEN") pr.headRefOid = headOf(pr.head);
const created = () => {
  const number = state.prs.length + 1;
  state.prs.push({ number, head: flag("--head"), state: "OPEN", headRefOid: headOf(flag("--head")) });
  return number;
};
const target = () => state.prs.find((candidate) => String(candidate.number) === args[2]);
function main() {
  if (args[0] === "api" && verb === "user") answer({ login: "captain" });
  if (args[0] !== "pr") fail("unsupported " + args.join(" "));
  if (verb === "list") {
    if (state.failList) fail("HTTP 401");
    const fields = flag("--json").split(",");
    const wanted = flag("--state");
    answer(state.prs
      .filter((pr) => pr.head === flag("--head") && (wanted === "all" || pr.state === "OPEN"))
      .map((pr) => Object.fromEntries(fields.map((field) => [field, pr[field]]))));
  }
  if (verb === "create") {
    const number = state.createNoop ? state.prs.length + 1 : created();
    if (state.createFails || state.createNoop) fail("HTTP 502");
    save();
    process.stdout.write("https://github.example/pull/" + number + "\\n");
    process.exit(0);
  }
  const pr = target();
  if (!pr) fail("no pull request " + args[2]);
  if (verb === "edit") answer({});
  if (verb === "view") answer({ state: pr.state, headRefOid: pr.headRefOid, url: "https://github.example/acme/app/pull/" + pr.number });
  if (verb === "merge") {
    if (state.moveHeadOnMerge) pr.headRefOid = state.moveHeadOnMerge;
    if (flag("--match-head-commit") !== pr.headRefOid) fail("Head branch was modified. Review and try the merge again.");
    if (!state.mergeIsNoop) pr.state = "MERGED";
    save();
    process.exit(0);
  }
  fail("unsupported " + args.join(" "));
}
const step = ((state.plan || {})[verb] || []).shift();
if (step && (step.fail !== undefined || step.hang)) {
  if (step.effect && verb === "create") created();
  if (step.effect && verb === "merge" && target()) target().state = "MERGED";
  if (step.head && target()) target().headRefOid = step.head;
  save();
  if (step.hang) {
    fs.writeFileSync(statePath + ".hung", "1");
    setInterval(() => {}, 1000);
  } else fail(step.fail);
} else {
  main();
}
`;

export function makeFakeGh(dir: string, initial: Partial<GhState> = {}): FakeGh {
  const path = join(dir, "gh-state.json");
  const read = (): GhState => JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ prs: [], calls: [], headSha: "a".repeat(40), ...initial }));
  return {
    command: script(join(dir, "gh"), GH_SOURCE),
    env: { GH_FAKE_STATE: path },
    state: read,
    update: (patch) => writeFileSync(path, JSON.stringify({ ...read(), ...patch })),
    merges: () => read().calls.filter((call) => call[1] === "merge"),
    hung: `${path}.hung`,
  };
}

export type PushStep = "network" | "silent" | "real";

export interface GitWrapper {
  command: string;
  env: NodeJS.ProcessEnv;
  /** How many times `git push` or `git fetch` was started. */
  pushes(): number;
}

const GIT_SOURCE = `
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "push" || args[0] === "fetch") {
  fs.appendFileSync(process.env.GIT_FAKE_LOG, "push\\n");
  const plan = JSON.parse(fs.readFileSync(process.env.GIT_FAKE_PLAN, "utf8"));
  const next = plan.shift() || "real";
  fs.writeFileSync(process.env.GIT_FAKE_PLAN, JSON.stringify(plan));
  if (next === "network") {
    process.stderr.write("fatal: unable to access 'https://example.test/r.git/': Could not resolve host: example.test\\n");
    process.exit(128);
  }
  if (next === "silent") process.exit(0);
}
const result = spawnSync("git", args, { stdio: "inherit" });
process.exit(result.status === null ? 1 : result.status);
`;

/** A `git` that plays the pushes and fetches in `plan` (then does them for real) and passes everything else to the real git. */
export function makeGitWrapper(dir: string, plan: PushStep[]): GitWrapper {
  const planFile = join(dir, "git-plan.json");
  const logFile = join(dir, "git-pushes.log");
  writeFileSync(planFile, JSON.stringify(plan));
  writeFileSync(logFile, "");
  return {
    command: script(join(dir, "git-wrapper"), GIT_SOURCE),
    env: { GIT_FAKE_PLAN: planFile, GIT_FAKE_LOG: logFile },
    pushes: () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).length,
  };
}

export interface Fixture {
  dir: string;
  /** A bare repository standing in for GitHub. */
  remote: string;
  /** A clone of it on `main`, holding README.md and old.txt. */
  repo: string;
  /** Where the unit worktrees go. */
  root: string;
  /** A git identity, and no reading of the user's git config. */
  env: NodeJS.ProcessEnv;
  git(cwd: string, ...args: string[]): string;
}

export function makeFixture(): Fixture {
  const dir = tempDir();
  const identity = { name: "Night Ferry", email: "night@example.test" };
  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    XDG_CONFIG_HOME: dir,
    ...FIXTURE_GIT_ENV,
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const remote = join(dir, "remote.git");
  const repo = join(dir, "repo");
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  git(dir, "clone", "-q", remote, repo);
  git(repo, "symbolic-ref", "HEAD", "refs/heads/main");
  writeFileSync(join(repo, "README.md"), "# demo\n");
  writeFileSync(join(repo, "old.txt"), "old\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "Start");
  git(repo, "push", "-q", "origin", "main");
  return { dir, remote, repo, root: join(dir, "worktrees"), env, git };
}
