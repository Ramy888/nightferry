import { createHash } from "node:crypto";
import type { Client } from "pg";
import { quoteIdent } from "../rehearsal/copy.ts";
import { close, connect, defaultSleep, errorCode } from "../rehearsal/db.ts";

export interface BackfillPlan {
  id: string;
  table: string;
  /** Unique, ordered integer or bigint column. */
  key: string;
  /** SQL assignments for the UPDATE, written by the maintainer's migration. */
  set: string;
  /** SQL condition selecting the rows to fill, written by the same migration. */
  where: string;
  batchSize: number;
}

export interface BatchReport {
  batch: number;
  fromKey: string;
  toKey: string;
  rows: number;
  /** True when this run continued progress recorded by an earlier run. */
  resumed: boolean;
}

export interface BackfillOptions {
  url: string;
  plan: BackfillPlan;
  onBatch?: (report: BatchReport) => void | Promise<void>;
  /** Pause between batches, in ms. */
  pauseMs?: number;
  /** How long to wait for another session's hold on the plan id. */
  lockWaitMs?: number;
  /** lock_timeout for the session, so it bounds every batch. */
  lockTimeoutMs?: number;
  /** Retries for a batch that timed out waiting for a lock or deadlocked. */
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface BackfillResult {
  /** Batches committed for this plan id, across every run. */
  batches: number;
  /** Rows updated for this plan id, across every run. */
  rows: number;
  /** Batches that earlier runs had already committed when this run began. */
  resumedFromBatch: number;
  alreadyFinished: boolean;
}

interface Progress {
  plan_hash: string;
  last_key: string | null;
  end_key: string | null;
  batches: number;
  rows: string;
  finished_at: Date | null;
}

interface Committed {
  fromKey: string;
  toKey: string;
  rows: number;
  batches: number;
  totalRows: number;
  finished: boolean;
}

const LOCK_POLL_MS = 100;
const RETRY_BASE_MS = 50;
const LOCK_NOT_AVAILABLE = "55P03";
const DEADLOCK_DETECTED = "40P01";

const CREATE_PROGRESS_SQL = `
CREATE TABLE IF NOT EXISTS nightferry_backfill (
  id text PRIMARY KEY,
  table_name text,
  plan_hash text,
  last_key text,
  end_key text,
  batches int NOT NULL DEFAULT 0,
  rows bigint NOT NULL DEFAULT 0,
  finished_at timestamptz
)`;

const quoteName = (name: string) => name.split(".").map(quoteIdent).join(".");

function planHash(plan: BackfillPlan): string {
  const { id, table, key, set, where, batchSize } = plan;
  return createHash("sha256")
    .update(JSON.stringify([id, table, key, set, where, batchSize]))
    .digest("hex");
}

function validate(plan: BackfillPlan): void {
  if (plan.id === "") throw new RangeError("plan id must not be empty");
  if (!Number.isInteger(plan.batchSize) || plan.batchSize < 1) {
    throw new RangeError("batchSize must be a positive integer");
  }
}

export async function runBackfill(options: BackfillOptions): Promise<BackfillResult> {
  const { plan } = options;
  validate(plan);
  const sleep = options.sleep ?? defaultSleep;
  const client = await connect(options.url);
  try {
    await client.query(`SET lock_timeout = '${Math.trunc(options.lockTimeoutMs ?? 1_000)}ms'`);
    await ensureProgressTable(client);
    await acquirePlanLock(client, plan.id, options.lockWaitMs ?? 10_000, sleep);
    const { progress, fresh } = await withRetries(options, sleep, () =>
      openProgress(client, plan),
    );
    if (progress.finished_at !== null) {
      return {
        batches: progress.batches,
        rows: Number(progress.rows),
        resumedFromBatch: progress.batches,
        alreadyFinished: !fresh,
      };
    }
    return await runBatches(client, options, progress, sleep);
  } finally {
    await close(client);
  }
}

async function ensureProgressTable(client: Client): Promise<void> {
  // Two first runs under different ids would race on CREATE TABLE IF NOT EXISTS.
  await client.query("BEGIN");
  try {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('nightferry_backfill:schema', 0))",
    );
    await client.query(CREATE_PROGRESS_SQL);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function acquirePlanLock(
  client: Client,
  id: string,
  waitMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let waited = 0; ; waited += LOCK_POLL_MS) {
    const { rows } = await client.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1::text, 0)) AS ok",
      [`nightferry_backfill:${id}`],
    );
    if (rows[0]?.ok) return;
    if (waited >= waitMs) {
      throw new Error(`backfill "${id}" is already running in another session`);
    }
    await sleep(LOCK_POLL_MS);
  }
}

async function readProgress(client: Client, id: string): Promise<Progress | undefined> {
  const { rows } = await client.query<Progress>(
    `SELECT plan_hash, last_key, end_key, batches, rows::text AS rows, finished_at
     FROM nightferry_backfill WHERE id = $1`,
    [id],
  );
  return rows[0];
}

/** Reads the progress row, creating it when this plan has never run. */
async function openProgress(
  client: Client,
  plan: BackfillPlan,
): Promise<{ progress: Progress; fresh: boolean }> {
  const hash = planHash(plan);
  const existing = await readProgress(client, plan.id);
  if (existing) {
    if (existing.plan_hash !== hash) {
      throw new Error(
        `backfill "${plan.id}" already has progress recorded for a different plan; ` +
          "use a new id or finish the old plan first",
      );
    }
    return { progress: existing, fresh: false };
  }
  const { rows } = await client.query<{ end_key: string | null }>(
    `SELECT max(${quoteIdent(plan.key)})::text AS end_key FROM ${quoteName(plan.table)}`,
  );
  await client.query(
    `INSERT INTO nightferry_backfill (id, table_name, plan_hash, end_key, finished_at)
     VALUES ($1, $2, $3, $4::text, CASE WHEN $4::text IS NULL THEN now() END)`,
    [plan.id, plan.table, hash, rows[0]?.end_key ?? null],
  );
  const created = await readProgress(client, plan.id);
  if (!created) throw new Error(`could not record progress for "${plan.id}"`);
  return { progress: created, fresh: true };
}

async function runBatches(
  client: Client,
  options: BackfillOptions,
  start: Progress,
  sleep: (ms: number) => Promise<void>,
): Promise<BackfillResult> {
  const { plan, onBatch, pauseMs = 0 } = options;
  const resumedFromBatch = start.batches;
  let lastKey = start.last_key;
  let batches = start.batches;
  let rows = Number(start.rows);
  for (;;) {
    const done = await withRetries(options, sleep, () =>
      commitBatch(client, plan, lastKey),
    );
    if (done === undefined) break;
    lastKey = done.toKey;
    ({ batches, totalRows: rows } = done);
    await onBatch?.({
      batch: done.batches,
      fromKey: done.fromKey,
      toKey: done.toKey,
      rows: done.rows,
      resumed: resumedFromBatch > 0,
    });
    if (done.finished) break;
    if (pauseMs > 0) await sleep(pauseMs);
  }
  return { batches, rows, resumedFromBatch, alreadyFinished: false };
}

async function withRetries<T>(
  options: BackfillOptions,
  sleep: (ms: number) => Promise<void>,
  attemptOnce: () => Promise<T>,
): Promise<T> {
  const retries = options.retries ?? 5;
  for (let attempt = 0; ; attempt++) {
    try {
      return await attemptOnce();
    } catch (error) {
      const code = errorCode(error);
      const retryable = code === LOCK_NOT_AVAILABLE || code === DEADLOCK_DETECTED;
      if (!retryable || attempt >= retries) throw error;
      await sleep(RETRY_BASE_MS * 2 ** attempt);
    }
  }
}

/**
 * Updates the next batch of rows and records it, in one transaction. Resolves
 * to undefined when no keys are left, after marking the plan finished.
 */
async function commitBatch(
  client: Client,
  plan: BackfillPlan,
  lastKey: string | null,
): Promise<Committed | undefined> {
  const key = quoteIdent(plan.key);
  const table = quoteName(plan.table);
  await client.query("BEGIN");
  try {
    const range = await client.query<{ from_key: string | null; to_key: string | null }>(
      `SELECT min(k)::text AS from_key, max(k)::text AS to_key FROM (
         SELECT ${key} AS k FROM ${table}
         WHERE ($1::bigint IS NULL OR ${key} > $1::bigint)
           AND ${key} <= (SELECT end_key::bigint FROM nightferry_backfill WHERE id = $2)
         ORDER BY ${key} LIMIT ${plan.batchSize}
       ) batch`,
      [lastKey, plan.id],
    );
    const { from_key: fromKey, to_key: toKey } = range.rows[0] ?? {};
    if (fromKey == null || toKey == null) {
      await client.query(
        "UPDATE nightferry_backfill SET finished_at = now() WHERE id = $1",
        [plan.id],
      );
      await client.query("COMMIT");
      return undefined;
    }
    const updated = await client.query(
      `UPDATE ${table} SET ${plan.set}
       WHERE ($1::bigint IS NULL OR ${key} > $1::bigint) AND ${key} <= $2::bigint
         AND (${plan.where})`,
      [lastKey, toKey],
    );
    const { rows } = await client.query<{ batches: number; rows: string; finished: boolean }>(
      `UPDATE nightferry_backfill
       SET last_key = $2::bigint::text, batches = batches + 1, rows = rows + $3::bigint,
           finished_at = CASE WHEN $2::bigint >= end_key::bigint THEN now() END
       WHERE id = $1
       RETURNING batches, rows::text AS rows, finished_at IS NOT NULL AS finished`,
      [plan.id, toKey, updated.rowCount ?? 0],
    );
    await client.query("COMMIT");
    const progress = rows[0];
    if (!progress) throw new Error(`progress row for "${plan.id}" disappeared`);
    return {
      fromKey,
      toKey,
      rows: updated.rowCount ?? 0,
      batches: progress.batches,
      totalRows: Number(progress.rows),
      finished: progress.finished,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}
