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

export async function rehearse(
  options: RehearseOptions,
): Promise<RehearsalResult> {
  if (!(options.baselineMs >= 0)) {
    throw new RangeError("baselineMs must not be negative");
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
    await sleep(options.baselineMs);
    const baseline = writers.snapshot();
    requireBaseline(baseline, options.baselineMs);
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

function requireBaseline(
  baseline: Record<string, WriterStats>,
  baselineMs: number,
): void {
  for (const [name, stats] of Object.entries(baseline)) {
    if (stats.successes === 0) {
      throw new Error(
        `writer "${name}" never succeeded during the ${baselineMs} ms baseline ` +
          `(${stats.attempts} attempts, errors ${JSON.stringify(stats.errors)}); nothing was measured`,
      );
    }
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
