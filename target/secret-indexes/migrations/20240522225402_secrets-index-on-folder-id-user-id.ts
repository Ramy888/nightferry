import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { TableName } from "../../secret-tables.ts";

// Postgres refuses CREATE and DROP INDEX CONCURRENTLY inside a transaction. The build is the only change, so an
// interrupted run leaves either no index or an invalid one, which the next run rebuilds.
export const config = { transaction: false };

// The name Knex gives upstream's `t.index(["folderId", "userId"])`, so the schema stays the same.
export const INDEX_NAME = "secrets_folderid_userid_index";
export const CREATE_INDEX_SQL = `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${INDEX_NAME}" ON "${TableName.Secret}" ("folderId", "userId")`;
export const DROP_INDEX_SQL = `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}"`;

// A build whose migration was killed can still be running in the database.
const WAIT_FOR_BUILD_MS = 10 * 60_000;

export const IN_TRANSACTION_MESSAGE =
  "Migration 20240522225402 builds and drops its index CONCURRENTLY, which PostgreSQL forbids inside a transaction " +
  "block. Apply it with transaction: false (autocommit) and run it again.";

// Knex marks a transaction it opened itself; one opened some other way shows in the database once it has written.
async function assertNoTransaction(knex: Knex): Promise<void> {
  const { rows } = await knex.raw(`SELECT txid_current_if_assigned() IS NOT NULL AS in_txn`);
  if (knex.isTransaction || rows[0].in_txn) throw new Error(IN_TRANSACTION_MESSAGE);
}

// As upstream, nothing is done unless the table and both columns are there.
async function canIndex(knex: Knex): Promise<boolean> {
  if (!(await knex.schema.hasTable(TableName.Secret))) return false;
  const hasFolderId = await knex.schema.hasColumn(TableName.Secret, "folderId");
  return hasFolderId && (await knex.schema.hasColumn(TableName.Secret, "userId"));
}

// The build holds SHARE UPDATE EXCLUSIVE, which lets writes go on, also while it waits for it, so it needs no
// lock_timeout: one would only leave an invalid index behind, which ensureIndex rebuilds on the next run.
export async function up(knex: Knex): Promise<void> {
  await assertNoTransaction(knex);
  if (!(await canIndex(knex))) return;
  const client: Client = await knex.client.acquireConnection();
  try {
    await ensureIndex({ client, name: INDEX_NAME, createSql: CREATE_INDEX_SQL, waitMs: WAIT_FOR_BUILD_MS });
  } finally {
    await knex.client.releaseConnection(client);
  }
}

export async function down(knex: Knex): Promise<void> {
  await assertNoTransaction(knex);
  if (await canIndex(knex)) await knex.raw(DROP_INDEX_SQL);
}
