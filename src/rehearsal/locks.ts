import type { Client } from "pg";
import { close, connect, defaultSleep } from "./db.ts";

export interface TableLock {
  /** Strongest lock mode held by a session that was blocking another. */
  mode: string;
  /** Longest time, in ms, a session was seen waiting on this table. */
  maxWaitMs: number;
}

export interface LockWatchOptions {
  url: string;
  everyMs: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface LockWatch {
  stop(): Promise<Record<string, TableLock>>;
}

const MODES_WEAKEST_FIRST = [
  "AccessShareLock",
  "RowShareLock",
  "RowExclusiveLock",
  "ShareUpdateExclusiveLock",
  "ShareLock",
  "ShareRowExclusiveLock",
  "ExclusiveLock",
  "AccessExclusiveLock",
];

const TABLE_NAME = `CASE WHEN n.nspname = 'public' THEN c.relname ELSE n.nspname || '.' || c.relname END`;
const USER_SCHEMAS = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'`;

const BLOCKING_SQL = `
SELECT ${TABLE_NAME} AS "table",
       g.mode AS mode,
       (EXTRACT(EPOCH FROM clock_timestamp() - w.waitstart) * 1000)::float8 AS wait_ms
FROM pg_locks w
JOIN pg_class c ON c.oid = w.relation
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_locks g
  ON g.locktype = 'relation'
 AND g.database = w.database
 AND g.relation = w.relation
 AND g.granted
 AND g.pid = ANY (pg_blocking_pids(w.pid))
WHERE w.locktype = 'relation'
  AND NOT w.granted
  AND w.database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND c.relkind IN ('r', 'p')
  AND ${USER_SCHEMAS}`;

const FILENODES_SQL = `
SELECT ${TABLE_NAME} AS "table", c.relfilenode::bigint AS filenode
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r' AND ${USER_SCHEMAS}`;

interface BlockingRow {
  table: string;
  mode: string;
  wait_ms: number | null;
}

export async function watchLocks(options: LockWatchOptions): Promise<LockWatch> {
  const { url, everyMs } = options;
  if (!(everyMs > 0)) throw new RangeError("everyMs must be greater than zero");
  const sleep = options.sleep ?? defaultSleep;
  const client = await connect(url);
  const found = new Map<string, TableLock>();
  let stopping = false;
  let failure: { error: unknown } | undefined;

  const loop = (async () => {
    while (!stopping) {
      try {
        const { rows } = await client.query<BlockingRow>(BLOCKING_SQL);
        for (const row of rows) merge(found, row);
      } catch (error) {
        failure = { error };
        return;
      }
      if (!stopping) await sleep(everyMs);
    }
  })();

  let stopped: Promise<Record<string, TableLock>> | undefined;
  const stop = async () => {
    stopping = true;
    await loop;
    await close(client);
    if (failure) throw failure.error;
    return Object.fromEntries(found);
  };
  return { stop: () => (stopped ??= stop()) };
}

function merge(found: Map<string, TableLock>, row: BlockingRow): void {
  const seen = found.get(row.table);
  const waitMs = Number(row.wait_ms ?? 0);
  if (seen === undefined) {
    found.set(row.table, { mode: row.mode, maxWaitMs: waitMs });
    return;
  }
  if (strength(row.mode) > strength(seen.mode)) seen.mode = row.mode;
  seen.maxWaitMs = Math.max(seen.maxWaitMs, waitMs);
}

function strength(mode: string): number {
  return MODES_WEAKEST_FIRST.indexOf(mode);
}

/** Maps each ordinary user table to its relfilenode; a rewrite changes it. */
export async function relfilenodes(
  client: Client,
): Promise<Record<string, number>> {
  const { rows } = await client.query<{ table: string; filenode: string }>(
    FILENODES_SQL,
  );
  return Object.fromEntries(rows.map((r) => [r.table, Number(r.filenode)]));
}
