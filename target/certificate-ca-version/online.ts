import type { Knex } from "knex";
import type { Client } from "pg";
import { ensureIndex } from "../../src/backfill/index-state.ts";
import { defaultSleep, errorCode } from "../../src/rehearsal/db.ts";

const LOCK_NOT_AVAILABLE = "55P03";
const DEADLOCK_DETECTED = "40P01";
const RETRY_PAUSE_MS = 100;
const INDEX_WAIT_MS = 60_000;
/** Every setting of a connection string that another connection to the same database needs too. */
const URL_PARAMETERS = ["application_name", "sslmode", "sslrootcert"];

export interface OnlineChange {
  /** Every table the statements lock, in the order in which they lock them. */
  tables: string[];
  statements: string[];
  attempts?: number;
}

/**
 * Runs the statements in one short transaction. A writer queues behind a strong lock that is waited for, so that wait is kept
 * to 50 ms and then tried again. The first lock lets every write pass; it is there to wait longer, because Postgres cancels an
 * autovacuum only for a session that has waited for a second.
 */
export async function alterOnline(knex: Knex, { tables, statements, attempts = 300 }: OnlineChange): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await knex.transaction(async (trx) => {
        await trx.raw("SET LOCAL lock_timeout = '5s'");
        for (const table of tables) await trx.raw(`LOCK TABLE "${table}" IN SHARE UPDATE EXCLUSIVE MODE`);
        await trx.raw("SET LOCAL lock_timeout = '50ms'");
        for (const statement of statements) await trx.raw(statement);
      });
      return;
    } catch (error) {
      const code = errorCode(error);
      const retryable = code === LOCK_NOT_AVAILABLE || code === DEADLOCK_DETECTED;
      if (!retryable || attempt >= attempts) throw error;
      await defaultSleep(RETRY_PAUSE_MS);
    }
  }
}

/** Throws when the query, which counts rows as `n`, finds any. */
export async function rejectRows(knex: Knex, problem: string, countSql: string): Promise<void> {
  const { rows } = await knex.raw<{ rows: { n: string }[] }>(countSql);
  const found = Number(rows[0]?.n);
  if (found !== 0) throw new Error(`${found} rows: ${problem}`);
}

export async function hasConstraint(knex: Knex, table: string, name: string): Promise<boolean> {
  const { rows } = await knex.raw<{ rows: unknown[] }>("SELECT 1 FROM pg_constraint WHERE conrelid = ?::regclass AND conname = ?", [
    `"${table}"`,
    name,
  ]);
  return rows.length > 0;
}

/** Builds an index without blocking writes, or adopts or repairs the one an interrupted run left. */
export async function buildIndex(knex: Knex, name: string, on: string, unique = false): Promise<void> {
  const client = (await knex.client.acquireConnection()) as Client;
  try {
    const createSql = `CREATE ${unique ? "UNIQUE " : ""}INDEX CONCURRENTLY "${name}" ON ${on}`;
    await ensureIndex({ client, name, createSql, waitMs: INDEX_WAIT_MS });
  } finally {
    await knex.client.releaseConnection(client);
  }
}

export const dropIndex = (knex: Knex, name: string): Knex.Raw => knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);

/** The URL of the database Knex is connected to, for `runBackfill`, which opens a connection of its own. */
export function connectionUrl(knex: Knex): string {
  const settings = knex.client.connectionSettings as Record<string, unknown>;
  const text = (name: string, otherwise = ""): string => {
    const value = settings[name];
    return typeof value === "string" || typeof value === "number" ? String(value) : otherwise;
  };
  if (text("connectionString") !== "") return text("connectionString");
  const url = new URL(`postgres://${text("host", "localhost")}:${text("port") || "5432"}`);
  url.username = encodeURIComponent(text("user"));
  url.password = encodeURIComponent(text("password"));
  url.pathname = `/${encodeURIComponent(text("database"))}`;
  for (const name of URL_PARAMETERS) {
    if (text(name) !== "") url.searchParams.set(name, text(name));
  }
  return url.toString();
}
