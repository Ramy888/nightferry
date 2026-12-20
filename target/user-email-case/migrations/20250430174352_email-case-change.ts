import type { Knex } from "knex";
import type { Client } from "pg";

import { runBackfill } from "../../../src/backfill/backfill.ts";
import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { close, connect, databaseUrl, errorCode } from "../../../src/rehearsal/db.ts";
import { TableName } from "../../tables.ts";

// An index cannot be built CONCURRENTLY in a transaction, so nothing undoes a run that fails. Every step can be repeated
// instead: each batch commits together with its progress, and the next run goes on from there and drops what is left over.
export const config = { transaction: false };

const BATCH_SIZE = 2000;
const PAUSE_MS = 20;
// A batch that waits for one row keeps the rows it already has from the app, so it gives up soon and tries again.
const BATCH_LOCK_TIMEOUT_MS = 100;
const BATCH_RETRIES = 8;
const INDEX_WAIT_MS = 60_000;
const UNIQUE_VIOLATION = "23505";
const UNIQUE_ATTEMPTS = 5;

const USERNAME_INDEX = `${TableName.Users}_lower_username_idx`;
/** Only there while the backfills of both columns walk the users by `KEY`. */
const BACKFILL_KEY_INDEX = `${TableName.Users}_email_case_backfill_key_idx`;

// `runBackfill` walks a bigint and the id is a uuid. Two ids with the same hash fall into the same batch.
// Indexes are written as Postgres prints them, or `ensureIndex` would not recognise its own on the next run.
const KEY = "hashtextextended((id)::text, (0)::bigint)";

interface LowerCase {
  /** Names the progress of the backfill and the view it goes through. */
  id: string;
  column: "email" | "username";
  /** Which users to change, besides being no ghost and having capitals. */
  where: string;
}

const EMAIL: LowerCase = { id: "users_email_lower_case", column: "email", where: "true" };

const USERNAME: LowerCase = {
  id: "users_username_lower_case",
  column: "username",
  where: `NOT EXISTS (
    SELECT FROM "${TableName.Users}" AS twin
    WHERE lower(twin.username) = lower(person.username) AND twin.id <> person.id
  )`,
};

/** The URL of the database Knex is connected to, with options such as `application_name` and `sslmode`. */
function urlOf(knex: Knex): string {
  // Knex hides the password from enumeration.
  const { database, password, ...options } = knex.client.connectionSettings;
  const url = new URL(databaseUrl("postgres://localhost", database));
  for (const [name, value] of Object.entries({ ...options, password })) {
    if (value && typeof value !== "object") url.searchParams.set(name, String(value));
  }
  return url.toString();
}

async function withConnection(knex: Knex, use: (client: Client, url: string) => Promise<void>): Promise<void> {
  const url = urlOf(knex);
  const client = await connect(url);
  try {
    await client.query("SET lock_timeout = '30s'");
    await use(client, url);
  } finally {
    await close(client);
  }
}

const indexUsers = (client: Client, name: string, expression: string) =>
  ensureIndex({
    client,
    name,
    createSql: `CREATE INDEX CONCURRENTLY ${name} ON ${TableName.Users} (${expression})`,
    waitMs: INDEX_WAIT_MS,
  });

const dropIndex = (client: Client, name: string) => client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);

/** Starts again where it stopped when someone takes the lower-case username between the check for twins and the update. */
async function backfill(url: string, { id, column }: LowerCase): Promise<void> {
  const plan = { id, table: id, key: "key", set: `${column} = lower(${column})`, where: "true", batchSize: BATCH_SIZE };
  for (let attempt = 1; ; attempt++) {
    try {
      await runBackfill({ url, plan, pauseMs: PAUSE_MS, lockTimeoutMs: BATCH_LOCK_TIMEOUT_MS, retries: BATCH_RETRIES });
      return;
    } catch (error) {
      if (errorCode(error) !== UNIQUE_VIOLATION || attempt === UNIQUE_ATTEMPTS) throw error;
    }
  }
}

async function toLowerCase(client: Client, url: string, change: LowerCase): Promise<void> {
  const { id, column, where } = change;
  await client.query(`
    CREATE OR REPLACE VIEW ${id} AS
    SELECT ${KEY} AS key, ${column}
    FROM "${TableName.Users}" AS person
    WHERE NOT "isGhost" AND ${column} <> lower(${column}) AND ${where}
  `);
  await backfill(url, change);
  await client.query(`DROP VIEW ${id}`);
}

export async function up(knex: Knex): Promise<void> {
  const hasEmail = await knex.schema.hasColumn(TableName.Users, "email");
  const hasUsername = await knex.schema.hasColumn(TableName.Users, "username");
  await withConnection(knex, async (client, url) => {
    await indexUsers(client, BACKFILL_KEY_INDEX, KEY);
    if (hasUsername) await indexUsers(client, USERNAME_INDEX, "lower((username)::text)");
    // Without statistics on the new expressions Postgres may read the whole table for every batch.
    await client.query(`ANALYZE "${TableName.Users}"`);
    if (hasEmail) await toLowerCase(client, url, EMAIL);
    if (hasUsername) await toLowerCase(client, url, USERNAME);
    await dropIndex(client, BACKFILL_KEY_INDEX);
  });
}

/** Which letters were capitals is not recorded, so the emails and usernames stay in lower case. */
export async function down(knex: Knex): Promise<void> {
  const hasProgress = await knex.schema.hasTable("nightferry_backfill");
  await withConnection(knex, async (client) => {
    for (const { id } of [EMAIL, USERNAME]) {
      await client.query(`DROP VIEW IF EXISTS ${id}`);
      // Or the next `up` would take the backfill for finished.
      if (hasProgress) await client.query("DELETE FROM nightferry_backfill WHERE id = $1", [id]);
    }
    await dropIndex(client, BACKFILL_KEY_INDEX);
    await dropIndex(client, USERNAME_INDEX);
  });
}
