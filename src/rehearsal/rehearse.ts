import { withCopy } from "./copy.ts";
import {
  close,
  connect,
  defaultSleep,
  errorCode,
  messageOf,
} from "./db.ts";
import {
  relfilenodes,
  watchLocks,
  type LockWatch,
  type TableLock,
} from "./locks.ts";
import {
  startWriters,
  type Writers,
  type WriteStatement,
  type WriterStats,
} from "./writers.ts";

export interface RehearseOptions {
  adminUrl: string;
  template: string;
  copyName: string;
  writers: WriteStatement[];
  migrate: (url: string) => Promise<unknown>;
  baselineMs: number;
  /** How much longer the baseline may last while a writer has not succeeded yet. */
  baselineLimitMs?: number;
  /** Runs on the copy after the writers have stopped; its answer must be JSON. */
  rowCheck?: (url: string) => Promise<unknown>;
  pauseMs?: number;
  lockEveryMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type Outcome =
  | { status: "completed" }
  | { status: "failed"; sqlstate: string; message: string };

export interface RehearsalResult {
  outcome: Outcome;
  durationMs: number;
  baselineMaxMs: number;
  longestBlockedWriteMs: number;
  writers: Record<string, WriterStats>;
  locks: Record<string, TableLock>;
  rewrittenTables: string[];
  writerErrors: Record<string, Record<string, number>>;
  rowCheck?: unknown;
}

const SQLSTATE = /^[0-9A-Z]{5}$/;
const BASELINE_LIMIT_MS = 10_000;
const BASELINE_POLL_MS = 5;
/** A writer refused this often without one success is broken, not slow. */
const HOPELESS_ATTEMPTS = 20;

export async function rehearse(
  options: RehearseOptions,
): Promise<RehearsalResult> {
  if (!(options.baselineMs >= 0)) {
    throw new RangeError("baselineMs must not be negative");
  }
  if (!((options.baselineLimitMs ?? BASELINE_LIMIT_MS) >= 0)) {
    throw new RangeError("baselineLimitMs must not be negative");
  }
  return withCopy(
    {
      adminUrl: options.adminUrl,
      template: options.template,
      name: options.copyName,
    },
    (url) => measure(url, options),
  );
}

async function measure(
  url: string,
  options: RehearseOptions,
): Promise<RehearsalResult> {
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? defaultSleep;
  const writers = await startWriters({
    url,
    statements: options.writers,
    pauseMs: options.pauseMs ?? 5,
    now,
    sleep,
  });
  let watch: LockWatch | undefined;
  try {
    const baseline = await measureBaseline(writers, options, now, sleep);
    const before = await readFilenodes(url);

    writers.mark();
    watch = await watchLocks({ url, everyMs: options.lockEveryMs ?? 20, sleep });
    const began = now();
    const outcome = await runMigration(options.migrate, url);
    const durationMs = now() - began;
    await writers.settle();

    const stats = await writers.stop();
    const locks = await watch.stop();
    const after = await readFilenodes(url);
    const rowCheck = options.rowCheck ? await options.rowCheck(url) : undefined;

    return {
      outcome,
      durationMs,
      baselineMaxMs: largest(baseline),
      longestBlockedWriteMs: largest(stats),
      writers: stats,
      locks,
      rewrittenTables: Object.keys(after)
        .filter((table) => before[table] !== undefined && before[table] !== after[table])
        .sort((a, b) => Number(a > b) - Number(a < b)),
      writerErrors: errorsOf(stats),
      ...(rowCheck === undefined ? {} : { rowCheck }),
    };
  } finally {
    await Promise.allSettled([writers.stop(), watch?.stop()]);
  }
}

async function measureBaseline(
  writers: Writers,
  { baselineMs, baselineLimitMs = BASELINE_LIMIT_MS }: RehearseOptions,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<Record<string, WriterStats>> {
  const began = now();
  await sleep(baselineMs);
  const deadline = now() + baselineLimitMs;
  for (;;) {
    const baseline = writers.snapshot();
    const silent = Object.entries(baseline).filter(([, s]) => s.successes === 0);
    if (silent.length === 0) return baseline;
    const failed =
      silent.find(([, s]) => s.attempts >= HOPELESS_ATTEMPTS) ??
      (now() >= deadline ? silent[0] : undefined);
    if (failed !== undefined) {
      const [name, stats] = failed;
      throw new Error(
        `writer "${name}" never succeeded during the ${Math.round(now() - began)} ms baseline ` +
          `(${stats.attempts} attempts, errors ${JSON.stringify(stats.errors)}); nothing was measured`,
      );
    }
    await sleep(BASELINE_POLL_MS);
  }
}

async function runMigration(
  migrate: (url: string) => Promise<unknown>,
  url: string,
): Promise<Outcome> {
  try {
    await migrate(url);
    return { status: "completed" };
  } catch (error) {
    const sqlstate = errorCode(error);
    if (sqlstate !== undefined && SQLSTATE.test(sqlstate)) {
      return { status: "failed", sqlstate, message: messageOf(error) };
    }
    throw error;
  }
}

async function readFilenodes(url: string): Promise<Record<string, number>> {
  const client = await connect(url);
  try {
    return await relfilenodes(client);
  } finally {
    await close(client);
  }
}

function largest(stats: Record<string, WriterStats>): number {
  return Math.max(0, ...Object.values(stats).map((s) => s.maxMs));
}

function errorsOf(
  stats: Record<string, WriterStats>,
): Record<string, Record<string, number>> {
  return Object.fromEntries(
    Object.entries(stats)
      .filter(([, s]) => Object.keys(s.errors).length > 0)
      .map(([name, s]) => [name, s.errors]),
  );
}
