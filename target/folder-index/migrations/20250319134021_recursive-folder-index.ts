import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { TableName } from "../../secret-tables.ts";

// Postgres refuses CREATE and DROP INDEX CONCURRENTLY inside a transaction. The build is the only change, so an
// interrupted run leaves either no index or an invalid one, which the next run rebuilds.
export const config = { transaction: false };

// The name Knex gives upstream's `t.index(["parentId", "name"])`, so the schema stays the same.
export const INDEX_NAME = "secret_folders_parentid_name_index";
export const CREATE_INDEX_SQL = `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${INDEX_NAME}" ON "${TableName.SecretFolder}" ("parentId", "name")`;

// A build whose migration was killed can still be running in the database.
const WAIT_FOR_BUILD_MS = 10 * 60_000;

export const IN_TRANSACTION_MESSAGE =
  "Migration 20250319134021 must not run inside a transaction block: it uses CREATE/DROP INDEX CONCURRENTLY, which " +
  "PostgreSQL forbids inside transactions. Configure the migration runner to apply this migration with transaction: false " +
  "(autocommit) before re-running.";

// A runner that ignores `config` hands over a transaction. Knex marks one it opened itself; the database still reports one
// that was opened some other way once it has written.
async function refuseTransaction(knex: Knex): Promise<void> {
  const { rows } = await knex.raw(`SELECT txid_current_if_assigned() IS NOT NULL AS in_txn`);
  if (knex.isTransaction || rows[0].in_txn) throw new Error(IN_TRANSACTION_MESSAGE);
}

// As upstream, nothing is done when either column is not there.
async function hasColumns(knex: Knex): Promise<boolean> {
  const doesParentColumExist = await knex.schema.hasColumn(TableName.SecretFolder, "parentId");
  const doesNameColumnExist = await knex.schema.hasColumn(TableName.SecretFolder, "name");
  return doesParentColumExist && doesNameColumnExist;
}

// SHARE UPDATE EXCLUSIVE, which lets writes go on, also while it is waited for. A lock_timeout here would only leave an
// invalid index behind, which ensureIndex rebuilds on the next run.
export async function up(knex: Knex): Promise<void> {
  await refuseTransaction(knex);
  if (!(await hasColumns(knex))) return;
  const client: Client = await knex.client.acquireConnection();
  try {
    await ensureIndex({ client, name: INDEX_NAME, createSql: CREATE_INDEX_SQL, waitMs: WAIT_FOR_BUILD_MS });
  } finally {
    await knex.client.releaseConnection(client);
  }
}

// The concurrent drop lets writes go on, and does nothing when the index is already gone.
export async function down(knex: Knex): Promise<void> {
  await refuseTransaction(knex);
  if (!(await hasColumns(knex))) return;
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}"`);
}
