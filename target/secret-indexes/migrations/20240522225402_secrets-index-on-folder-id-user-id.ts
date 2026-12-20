import type { Knex } from "knex";
import type { Client } from "pg";
import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { TableName } from "../../secret-tables.ts";

// Postgres refuses to build or drop an index CONCURRENTLY inside a transaction.
export const config = { transaction: false };

// The name Knex gave the index in the original migration.
const INDEX = "secrets_folderid_userid_index";
const WAIT_FOR_RUNNING_BUILD_MS = 5 * 60_000;

async function hasIndexedColumns(knex: Knex): Promise<boolean> {
  return (
    (await knex.schema.hasTable(TableName.Secret)) &&
    (await knex.schema.hasColumn(TableName.Secret, "folderId")) &&
    (await knex.schema.hasColumn(TableName.Secret, "userId"))
  );
}

// CONCURRENTLY takes SHARE UPDATE EXCLUSIVE on the table, which no INSERT, UPDATE or SELECT waits for. There is no
// lock_timeout because waiting for a long transaction holds up nobody, and giving up would leave an invalid index.
export async function up(knex: Knex): Promise<void> {
  if (!(await hasIndexedColumns(knex))) return;
  const client: Client = await knex.client.acquireConnection();
  try {
    await ensureIndex({
      client,
      name: INDEX,
      createSql: `CREATE INDEX CONCURRENTLY "${INDEX}" ON "${TableName.Secret}" ("folderId", "userId")`,
      waitMs: WAIT_FOR_RUNNING_BUILD_MS,
    });
  } finally {
    await knex.client.releaseConnection(client);
  }
}

// A plain DROP INDEX takes ACCESS EXCLUSIVE on the table, which makes even reads wait.
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${INDEX}"`);
}
