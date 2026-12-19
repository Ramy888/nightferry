import type { Client } from "pg";
import { close, connect, defaultSleep, errorCode } from "./db.ts";

export interface WriteStatement {
  name: string;
  sql: string;
  params?: (n: number) => unknown[];
}

export interface WriterStats {
  attempts: number;
  successes: number;
  /** Failed attempts per SQLSTATE; "unknown" when the error carries none. */
  errors: Record<string, number>;
  maxMs: number;
  p50Ms: number;
  p99Ms: number;
}

export interface WritersOptions {
  url: string;
  statements: WriteStatement[];
  pauseMs: number;
  /** How long stop() and settle() wait for an attempt that is still blocked. */
  drainMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface Writers {
  /** Forget everything recorded so far. */
  mark(): void;
  snapshot(): Record<string, WriterStats>;
  /** Resolves once every writer has finished an attempt that began after this call. */
  settle(): Promise<void>;
  stop(): Promise<Record<string, WriterStats>>;
}

interface Writer {
  statement: WriteStatement;
  client: Client;
  started: number;
  finished: number;
  inflightSince: number | undefined;
  latencies: number[];
  successes: number;
  errors: Map<string, number>;
}

const POLL_MS = 5;

export async function startWriters(options: WritersOptions): Promise<Writers> {
  const { url, statements, pauseMs } = options;
  const drainMs = options.drainMs ?? 30_000;
  if (statements.length === 0) {
    throw new RangeError("at least one write statement is required");
  }
  if (new Set(statements.map((s) => s.name)).size !== statements.length) {
    throw new RangeError("write statement names must be unique");
  }
  if (!(pauseMs >= 0)) throw new RangeError("pauseMs must not be negative");
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? defaultSleep;

  const clients: Client[] = [];
  try {
    for (let i = 0; i < statements.length; i++) clients.push(await connect(url));
  } catch (error) {
    await Promise.all(clients.map(close));
    throw error;
  }

  const writers: Writer[] = statements.map((statement, i) => ({
    statement,
    client: clients[i]!,
    started: 0,
    finished: 0,
    inflightSince: undefined,
    latencies: [],
    successes: 0,
    errors: new Map(),
  }));
  let stopping = false;

  const run = async (writer: Writer) => {
    while (!stopping) {
      const n = ++writer.started;
      const began = now();
      writer.inflightSince = began;
      let code: string | undefined;
      try {
        await attempt(writer, n);
      } catch (error) {
        code = errorCode(error) ?? "unknown";
      }
      // stop() gave up on this attempt and already recorded it.
      if (writer.inflightSince === undefined) return;
      record(writer, now() - began, code);
      writer.inflightSince = undefined;
      writer.finished = n;
      if (!stopping) await sleep(pauseMs);
    }
  };
  const loops = writers.map(run);

  const snapshot = () =>
    Object.fromEntries(writers.map((w) => [w.statement.name, statsOf(w)]));

  let stopped: Promise<Record<string, WriterStats>> | undefined;
  const stop = async () => {
    stopping = true;
    const deadline = now() + drainMs;
    while (
      writers.some((w) => w.inflightSince !== undefined) &&
      now() < deadline
    ) {
      await sleep(POLL_MS);
    }
    for (const writer of writers) {
      if (writer.inflightSince === undefined) continue;
      record(writer, now() - writer.inflightSince, "unfinished");
      writer.inflightSince = undefined;
    }
    const result = snapshot();
    await Promise.all(writers.map((w) => close(w.client)));
    await Promise.all(loops);
    return result;
  };

  return {
    mark() {
      for (const writer of writers) {
        writer.latencies = [];
        writer.successes = 0;
        writer.errors = new Map();
      }
    },
    snapshot,
    async settle() {
      const targets = writers.map((w) => w.started + 1);
      const deadline = now() + drainMs;
      while (
        !stopping &&
        now() < deadline &&
        writers.some((w, i) => w.finished < targets[i]!)
      ) {
        await sleep(POLL_MS);
      }
    },
    stop: () => (stopped ??= stop()),
  };
}

async function attempt(writer: Writer, n: number): Promise<void> {
  const { sql, params } = writer.statement;
  const values = params?.(n);
  await (values === undefined
    ? writer.client.query(sql)
    : writer.client.query(sql, values));
}

function record(writer: Writer, ms: number, code: string | undefined): void {
  writer.latencies.push(ms);
  if (code === undefined) {
    writer.successes++;
  } else {
    writer.errors.set(code, (writer.errors.get(code) ?? 0) + 1);
  }
}

function statsOf(writer: Writer): WriterStats {
  const sorted = [...writer.latencies].sort((a, b) => a - b);
  return {
    attempts: sorted.length,
    successes: writer.successes,
    errors: Object.fromEntries(writer.errors),
    maxMs: sorted.at(-1) ?? 0,
    p50Ms: percentile(sorted, 0.5),
    p99Ms: percentile(sorted, 0.99),
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}
