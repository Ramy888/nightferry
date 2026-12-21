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

// Knex marks a transaction it opened itself. The query detects one opened some other way on this connection: a
// transaction already assigned an id, or any open block, whose now() stays at its start while statements move on.
export const IN_TRANSACTION_SQL =
  "SELECT txid_current_if_assigned() IS NOT NULL OR now() <> statement_timestamp() AS in_txn";

async function assertNoTransaction(knex: Knex, client: Client): Promise<void> {
  if (knex.isTransaction) throw new Error(IN_TRANSACTION_MESSAGE);
  const { rows } = await client.query<{ in_txn: boolean }>(IN_TRANSACTION_SQL);
  if (rows[0]?.in_txn) throw new Error(IN_TRANSACTION_MESSAGE);
}

// The check and the change run on the one connection, so the check is about the connection that changes the index.
async function onOwnConnection(knex: Knex, work: (client: Client) => Promise<void>): Promise<void> {
  if (knex.isTransaction) throw new Error(IN_TRANSACTION_MESSAGE);
  const client: Client = await knex.client.acquireConnection();
  try {
    await assertNoTransaction(knex, client);
    await work(client);
  } finally {
    await knex.client.releaseConnection(client);
  }
}

// As upstream, nothing is done unless the table and both columns are there.
// Asked on the pinned connection, so a pool of one connection cannot wait on itself.
async function canIndex(client: Client): Promise<boolean> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = $1 AND column_name IN ('folderId', 'userId')`,
    [TableName.Secret],
  );
  return rows[0]?.n === 2;
}

// The build holds SHARE UPDATE EXCLUSIVE, which lets writes go on, also while it waits for it, so it needs no
// lock_timeout: one would only leave an invalid index behind, which ensureIndex rebuilds on the next run.
export async function up(knex: Knex): Promise<void> {
  await onOwnConnection(knex, async (client) => {
    if (!(await canIndex(client))) return;
    await ensureIndex({ client, name: INDEX_NAME, createSql: CREATE_INDEX_SQL, waitMs: WAIT_FOR_BUILD_MS });
  });
}

export async function down(knex: Knex): Promise<void> {
  await onOwnConnection(knex, async (client) => {
    if (await canIndex(client)) await client.query(DROP_INDEX_SQL);
  });
}
