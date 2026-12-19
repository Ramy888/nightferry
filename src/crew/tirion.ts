import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSleep, exitCode, killGroup, run, withRetry } from "./process.ts";

export interface TirionOptions {
  /** The git worktree Tirion works in. */
  worktree: string;
  /** Holds the prompt, result, log and pid files, outside the worktree so that committing the work never picks them up. */
  dir: string;
  sessionId: string;
  prompt: string;
  timeoutSeconds: number;
  maxModelRequests: number;
  command?: string;
  /** Added to this process's environment (the provider comes from there). Never logged. */
  env?: NodeJS.ProcessEnv;
  /** Tirion is killed this long after it starts if it has not ended on its own. Default: its own timeout plus a minute. */
  killAfterMs?: number;
  /** A hooks file (see approve.ts) that decides what Tirion may do instead of denying everything that asks. */
  hooksConfig?: string;
  /** Hosts Tirion may reach. */
  allowNetwork?: readonly string[];
  /** Dropped provider connections resumed before giving up. Default 5. */
  resumes?: number;
  /** First wait before a resume; it doubles. Default 20 s. */
  resumeWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface TirionResult {
  outcome: "completed" | "failed" | "timeout";
  summary: string;
  sessionId: string;
  seconds: number;
}

export interface TirionFiles {
  prompt: string;
  result: string;
  log: string;
  pid: string;
}

export interface PidRecord {
  pid: number;
  startedAt: string;
}

export type OrphanState = "none" | "ended" | "timeout";

export interface OrphanOptions {
  timeoutMs: number;
  pollMs: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface Ended {
  code: number;
  timedOut: boolean;
  /** What Tirion printed during this attempt only. */
  output: string;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** What Tirion prints when the provider's connection dropped, which can pass. */
export const DROPPED = /provider stream failed/i;
const TIMED_OUT = /time(d)?[ _-]?out/i;
const HOST = /^[A-Za-z0-9*][A-Za-z0-9.*-]*$/;
const GONE_POLLS = 100;
const DEFAULT_RESUMES = 5;
const DEFAULT_RESUME_WAIT_MS = 20_000;
const KILL_GRACE_MS = 60_000;

export function tirionFiles(dir: string, sessionId: string): TirionFiles {
  if (!SESSION_ID.test(sessionId)) throw new Error(`session id "${sessionId}" may use only letters, digits, ".", "_" and "-"`);
  return {
    prompt: join(dir, `${sessionId}.prompt.md`),
    result: join(dir, `${sessionId}.result.json`),
    log: join(dir, `${sessionId}.log`),
    pid: join(dir, `${sessionId}.pid`),
  };
}

/** When the process with this pid started, as `ps` reports it; undefined when no such process is running. */
export async function processStart(pid: number): Promise<string | undefined> {
  if (!Number.isInteger(pid) || pid <= 1) return undefined;
  const result = await run("ps", ["-o", "lstart=", "-p", String(pid)], {
    cwd: tmpdir(),
    env: { LC_ALL: "C" },
    timeoutMs: 10_000,
  });
  const text = result.stdout.trim().replace(/\s+/g, " ");
  if (result.code !== 0 || text === "") return undefined;
  const at = Date.parse(text);
  return Number.isNaN(at) ? text : new Date(at).toISOString();
}

function readPidFile(file: string): PidRecord | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof value !== "object" || value === null) return undefined;
    const { pid, startedAt } = value as Record<string, unknown>;
    if (typeof pid !== "number" || !Number.isInteger(pid) || typeof startedAt !== "string") return undefined;
    return { pid, startedAt };
  } catch {
    return undefined;
  }
}

/** A pid can be reused by another program: the process counts only if it started when we recorded. */
async function isTheSameProcess(record: PidRecord): Promise<boolean> {
  const started = await processStart(record.pid);
  return started !== undefined && started === record.startedAt;
}

/** A `ps -o pid=,args=` line as its pid and its arguments; undefined when it does not start with a pid and a gap. */
function splitPsLine(line: string): { pid: number; rest: string } | undefined {
  const trimmed = line.trimStart();
  const gap = trimmed.search(/\s/);
  if (gap <= 0) return undefined;
  const pidText = trimmed.slice(0, gap);
  for (const char of pidText) if (char < "0" || char > "9") return undefined;
  return { pid: Number(pidText), rest: trimmed.slice(gap).trimStart() };
}

/**
 * The process running Tirion for this session, found by its own `--session-id <id>` argument.
 * This works even when the process that started it was killed before it could write the pid file.
 * Throws when the process list cannot be read, because then nothing is known.
 */
export async function findSessionProcess(sessionId: string): Promise<PidRecord | undefined> {
  const listed = await run("ps", ["-axww", "-o", "pid=,args="], { cwd: tmpdir(), env: { LC_ALL: "C" }, timeoutMs: 10_000 });
  if (listed.code !== 0) throw new Error(`ps failed (exit ${listed.code}): ${listed.stderr.trim()}`);
  for (const line of listed.stdout.split("\n")) {
    const parsed = splitPsLine(line);
    if (!parsed || parsed.pid === process.pid) continue;
    const { pid, rest } = parsed;
    const words = rest.split(/\s+/);
    if (!words.some((word, at) => word === "--session-id" && words[at + 1] === sessionId)) continue;
    const startedAt = await processStart(pid);
    if (startedAt !== undefined) return { pid, startedAt };
  }
  return undefined;
}

/** A Tirion of this session that an earlier process left running: from its pid file, or else from the process list. */
async function findOrphan(files: TirionFiles, sessionId: string): Promise<PidRecord | undefined> {
  const recorded = readPidFile(files.pid);
  if (recorded && (await isTheSameProcess(recorded))) return recorded;
  return findSessionProcess(sessionId);
}

export async function waitForOrphan(dir: string, sessionId: string, options: OrphanOptions): Promise<OrphanState> {
  if (!(options.pollMs > 0)) throw new RangeError("pollMs must be greater than zero");
  if (!(options.timeoutMs >= 0)) throw new RangeError("timeoutMs must not be negative");
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const record = await findOrphan(tirionFiles(dir, sessionId), sessionId);
  if (!record) return "none";
  const deadline = now() + options.timeoutMs;
  for (;;) {
    await sleep(options.pollMs);
    if (!(await isTheSameProcess(record))) return "ended";
    if (now() >= deadline) break;
  }
  killGroup(record.pid);
  for (let polls = 0; polls < GONE_POLLS && (await isTheSameProcess(record)); polls += 1) {
    await sleep(options.pollMs);
  }
  return "timeout";
}

function tail(text: string, length = 400): string {
  const trimmed = text.trim();
  return trimmed.length > length ? `…${trimmed.slice(-length)}` : trimmed;
}

function sizeOf(file: string): number {
  return existsSync(file) ? statSync(file).size : 0;
}

function tirionArgs(options: TirionOptions, files: TirionFiles): string[] {
  return [
    "--prompt", `@${files.prompt}`,
    "--session-id", options.sessionId,
    "--resume-existing",
    "--prompt-permission-mode", "fail-on-ask",
    "--access", "workspace",
    "--timeout", String(options.timeoutSeconds),
    "--max-model-requests", String(options.maxModelRequests),
    "--result-file", files.result,
    ...(options.hooksConfig ? ["--hooks-config", `@${options.hooksConfig}`] : []),
    ...(options.allowNetwork?.length ? [`--allow-network=${options.allowNetwork.join(",")}`] : []),
  ];
}

/** Starts Tirion detached, so killing this process leaves it working, and records who it is before waiting. */
async function launch(options: TirionOptions, files: TirionFiles): Promise<Ended> {
  rmSync(files.result, { force: true });
  const offset = sizeOf(files.log);
  const log = openSync(files.log, "a");
  const child = spawn(options.command ?? "tirion", tirionArgs(options, files), {
    cwd: options.worktree,
    env: { ...process.env, ...options.env },
    detached: true,
    stdio: ["ignore", log, log],
  });
  closeSync(log);
  const started = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.once("spawn", resolve);
  });
  const exited = new Promise<number>((resolve) => {
    child.once("exit", (code, signal) => resolve(exitCode(code, signal)));
  });
  await started;
  const pid = child.pid as number;
  const record: PidRecord = { pid, startedAt: (await processStart(pid)) ?? "" };
  writeFileSync(files.pid, JSON.stringify(record));
  let timedOut = false;
  const killAfterMs = options.killAfterMs ?? options.timeoutSeconds * 1000 + KILL_GRACE_MS;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(pid);
  }, killAfterMs);
  const code = await exited;
  clearTimeout(timer);
  rmSync(files.pid, { force: true });
  return { code, timedOut, output: readFileSync(files.log, "utf8").slice(offset) };
}

interface ResultFile {
  status: string;
  finalText: string | null;
}

function readResult(file: string): ResultFile | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as { outcome?: { status?: unknown }; final_text?: unknown };
    const status = value.outcome?.status;
    if (typeof status !== "string") return undefined;
    return { status, finalText: typeof value.final_text === "string" ? value.final_text : null };
  } catch {
    return undefined;
  }
}

function judge(ended: Ended, result: ResultFile | undefined): Pick<TirionResult, "outcome" | "summary"> {
  if (ended.timedOut) return { outcome: "timeout", summary: `Tirion was still running when it was stopped: ${tail(ended.output)}` };
  if (!result) {
    return { outcome: "failed", summary: `no readable result file (exit ${ended.code}): ${tail(ended.output)}` };
  }
  const summary = result.finalText ?? "";
  if (result.status === "completed" && ended.code === 0) return { outcome: "completed", summary };
  if (TIMED_OUT.test(result.status)) return { outcome: "timeout", summary: summary || result.status };
  return { outcome: "failed", summary: summary || `Tirion ended ${result.status} (exit ${ended.code}): ${tail(ended.output)}` };
}

export async function runTirion(options: TirionOptions): Promise<TirionResult> {
  const files = tirionFiles(options.dir, options.sessionId);
  if (!(options.timeoutSeconds > 0) || !(options.maxModelRequests > 0)) {
    throw new RangeError("timeoutSeconds and maxModelRequests must be greater than zero");
  }
  for (const host of options.allowNetwork ?? []) {
    if (!HOST.test(host)) throw new RangeError(`"${host}" is not a host name`);
  }
  const now = options.now ?? Date.now;
  const began = now();
  mkdirSync(options.dir, { recursive: true });
  const earlier = await findOrphan(files, options.sessionId);
  if (earlier) {
    throw new Error(`a Tirion from an earlier process (pid ${earlier.pid}) is still running in session ${options.sessionId}`);
  }
  writeFileSync(files.prompt, options.prompt);
  const ended = await withRetry(() => launch(options, files), {
    tries: 1 + (options.resumes ?? DEFAULT_RESUMES),
    waitMs: options.resumeWaitMs ?? DEFAULT_RESUME_WAIT_MS,
    sleep: options.sleep,
    retryable: (attempt) =>
      attempt.ok && !attempt.value.timedOut && attempt.value.code === 1 && DROPPED.test(attempt.value.output),
  });
  const judged = judge(ended, readResult(files.result));
  return { ...judged, sessionId: options.sessionId, seconds: (now() - began) / 1000 };
}
