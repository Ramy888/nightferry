import { spawn } from "node:child_process";
import { constants } from "node:os";

export interface RunOptions {
  cwd: string;
  /** Added to this process's environment. */
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  input?: string;
}

export interface RunResult {
  /** A program ended by a signal reports 128 plus the signal number. */
  code: number;
  stdout: string;
  stderr: string;
}

export class RunTimeout extends Error {
  constructor(command: string, timeoutMs: number) {
    super(`${command} did not finish within ${timeoutMs} ms and was killed`);
    this.name = "RunTimeout";
  }
}

export function exitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  return 128 + (signal ? (constants.signals[signal] ?? 0) : 0);
}

/** Kills a process group. `process.kill(-1)` would signal every process we may signal, so the pid is checked first. */
export function killGroup(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1) throw new RangeError(`refusing to kill process group ${pid}`);
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/** Rejects only when the program cannot start or runs out of time; a non-zero exit is a result. */
export async function run(command: string, args: readonly string[], options: RunOptions): Promise<RunResult> {
  if (!(options.timeoutMs > 0)) throw new RangeError("timeoutMs must be greater than zero");
  return new Promise<RunResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      if (child.pid !== undefined) killGroup(child.pid);
      reject(new RunTimeout(command, options.timeoutMs));
    }, options.timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: exitCode(code, signal), stdout, stderr });
    });
    child.stdin.end(options.input ?? "");
  });
}

export type Attempt<T> = { ok: true; value: T } | { ok: false; error: unknown };

export interface RetryOptions<T> {
  /** Attempts in all, the first included. */
  tries: number;
  /** Wait before the second attempt; it doubles each time after that. */
  waitMs: number;
  /** Sees what an attempt returned or threw. */
  retryable: (attempt: Attempt<T>) => boolean;
  /** Told about each attempt that is about to be repeated. */
  onRetry?: (attempt: Attempt<T>) => void;
  sleep?: (ms: number) => Promise<void>;
}

export const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function withRetry<T>(attempt: () => Promise<T>, options: RetryOptions<T>): Promise<T> {
  if (!Number.isInteger(options.tries) || options.tries < 1) throw new RangeError("tries must be a positive integer");
  if (!(options.waitMs >= 0)) throw new RangeError("waitMs must not be negative");
  const sleep = options.sleep ?? defaultSleep;
  let wait = options.waitMs;
  for (let tried = 1; ; tried += 1) {
    const result = await attempt().then(
      (value): Attempt<T> => ({ ok: true, value }),
      (error: unknown): Attempt<T> => ({ ok: false, error }),
    );
    if (tried >= options.tries || !options.retryable(result)) {
      if (result.ok) return result.value;
      throw result.error;
    }
    options.onRetry?.(result);
    await sleep(wait);
    wait *= 2;
  }
}
