import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { targets } from "../../target/targets.ts";
import { run } from "../crew/process.ts";
import { errorCode, messageOf } from "../rehearsal/db.ts";
import { judgeMigration, type JudgeSettings, type OriginalResult } from "./judge.ts";
import { judgedRoot, resultFile } from "./paths.ts";
import { schemaShape } from "./schema.ts";
import type { Target } from "./target.ts";

export interface CommandSettings extends Omit<JudgeSettings, "report"> {
  now?: () => Date;
  print?: (line: string) => void;
  printError?: (line: string) => void;
}

interface Arguments {
  target: Target;
  root: string;
  sha: string;
  out: string;
  original?: string;
  rows?: number;
  runs?: number;
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_TIMEOUT_MS = 60_000;
const JUDGED_PATHS = ["target", "src", "test"];

const originalShape = z.object({
  target: z.string(),
  runs: z.array(z.object({ outcome: z.object({ status: z.enum(["completed", "failed"]) }), schema: schemaShape })),
  quietSchema: schemaShape.optional(),
});

function wholeNumber(text: string | undefined, name: string): number | undefined {
  if (text === undefined) return undefined;
  if (!/^[1-9]\d{0,9}$/.test(text)) throw new Error(`--${name} must be a positive whole number`);
  return Number(text);
}

function readArguments(args: string[]): Arguments {
  const text = { type: "string" } as const;
  const { values } = parseArgs({ args, options: { target: text, root: text, sha: text, out: text, original: text, rows: text, runs: text } });
  const { target: name, root, sha, out, original } = values;
  if (!name || !root || !sha || !out) throw new Error("--target, --root, --sha and --out are all needed");
  const target = targets.get(name);
  if (target === undefined) throw new Error(`no target named ${JSON.stringify(name)}; there is ${[...targets.keys()].join(", ")}`);
  if (!FULL_SHA.test(sha)) throw new Error("--sha must be a full lowercase commit sha");
  return {
    target,
    root: judgedRoot(root),
    sha,
    out: resultFile("--out", out),
    original: original === undefined ? undefined : resultFile("--original", original),
    rows: wholeNumber(values.rows, "rows"),
    runs: wholeNumber(values.runs, "runs"),
  };
}

async function git(root: string, args: string[]): Promise<string> {
  const { code, stdout, stderr } = await run("git", args, { cwd: root, env: { LC_ALL: "C" }, timeoutMs: GIT_TIMEOUT_MS });
  if (code !== 0) throw new Error(`git ${args[0]} failed in the root (exit ${code}): ${stderr.trim()}`);
  return stdout;
}

/** Throws unless `root` is a checkout of `sha` and the files that are run are exactly the committed ones. */
async function requireCommit(root: string, sha: string): Promise<void> {
  // Inside another repository, git would answer for that one.
  const top = (await git(root, ["rev-parse", "--show-toplevel"])).trim();
  if (realpathSync(top) !== realpathSync(root)) throw new Error("the root is not the top folder of a git checkout");
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();
  if (head !== sha) throw new Error(`the root is at ${head}, not at ${sha}`);
  const status = await git(root, ["status", "--porcelain", "--untracked-files=all", "--ignored", "--", ...JUDGED_PATHS]);
  const changed = status.split("\n").filter((line) => line !== "" && !line.endsWith(".DS_Store"));
  if (changed.length > 0) throw new Error(`the root has files that are not as committed: ${changed.map((line) => line.slice(3)).join(", ")}`);
  // Files marked assume-unchanged or skip-worktree are left out of the status, whatever they hold.
  const tracked = (await git(root, ["ls-files", "-v", "--", ...JUDGED_PATHS])).split("\n");
  const hidden = tracked.filter((line) => line !== "" && !line.startsWith("H "));
  if (hidden.length > 0) throw new Error(`git is told to overlook changes in the root: ${hidden.map((line) => line.slice(2)).join(", ")}`);
}

function readOriginal(file: string): OriginalResult {
  try {
    return originalShape.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    throw new Error(`--original is not a readable result of the judge (${errorCode(error) ?? "unexpected content"})`);
  }
}

function writeWhole(file: string, text: string): void {
  const unfinished = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(unfinished, text);
    renameSync(unfinished, file);
  } finally {
    rmSync(unfinished, { force: true });
  }
}

function oneLine(error: unknown, adminUrl: string | undefined): string {
  const message = messageOf(error) || (errorCode(error) ?? "unknown error");
  const safe = adminUrl ? message.replaceAll(adminUrl, "the database") : message;
  return safe.replaceAll(/\s+/g, " ").trim();
}

/** Judges and writes the result. Returns the exit code: 0 whenever a result was written, whatever the verdict. */
export async function main(args: string[], env: NodeJS.ProcessEnv, settings: CommandSettings = {}): Promise<number> {
  const { now = () => new Date(), print = console.log, printError = console.error, ...judging } = settings;
  const adminUrl = env.NIGHTFERRY_DATABASE_URL;
  try {
    const { target, root, sha, out, original: originalFile, rows, runs } = readArguments(args);
    // Whatever goes wrong from here on, an earlier result must not be taken for this one.
    rmSync(out, { force: true });
    mkdirSync(dirname(out), { recursive: true });
    if (!adminUrl) throw new Error("NIGHTFERRY_DATABASE_URL is not set");
    const startedAt = now().toISOString();
    const original = originalFile === undefined ? undefined : readOriginal(originalFile);
    await requireCommit(root, sha);
    print(`judging ${target.name} at ${sha}`);
    const result = await judgeMigration({ ...judging, target, root, sha, adminUrl, rows, runs, original, report: print });
    await requireCommit(root, sha);
    writeWhole(out, `${JSON.stringify({ sha, startedAt, finishedAt: now().toISOString(), ...result }, null, 2)}\n`);
    print(`result written to ${out}`);
    return 0;
  } catch (error) {
    printError(`judge: ${oneLine(error, adminUrl)}`);
    return 1;
  }
}

/** Runs `main` as the whole process, whose exit code a migration cannot turn into a success by exiting early. */
export async function runCommand(settings?: CommandSettings): Promise<void> {
  let code: number | undefined;
  process.on("exit", () => {
    if (code === undefined) console.error("judge: the process ended before a result was written");
    process.exitCode = code ?? 1;
  });
  code = await main(process.argv.slice(2), process.env, settings);
  // The migration may have left connections or timers open.
  process.exit(code);
}

const started = process.argv[1];
if (started !== undefined && existsSync(started) && realpathSync(started) === fileURLToPath(import.meta.url)) await runCommand();
