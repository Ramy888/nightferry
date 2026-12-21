import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { briefly } from "../../certificates/online.ts";
import { CertificateTableName as TableName } from "../../certificate-slice.ts";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../../triggers.ts";

// Postgres refuses CREATE INDEX CONCURRENTLY inside a transaction. The table of settings is created in a transaction of
// its own instead, so it comes with its trigger or not at all, and every step can run again after an interruption.
export const config = { transaction: false };

export const INDEX_NAME = "idx_certificates_not_after";
export const CREATE_INDEX_SQL = `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${INDEX_NAME}" ON "${TableName.Certificate}" ("notAfter")`;

// A build whose migration was killed can still be running in the database.
const WAIT_FOR_BUILD_MS = 10 * 60_000;

// The foreign key takes SHARE ROW EXCLUSIVE on projects, which `briefly` waits for at most 100 ms at a time.
async function createCleanupConfig(trx: Knex.Transaction): Promise<void> {
  if (await trx.schema.hasTable(TableName.CertificateCleanupConfig)) return;
  await trx.schema.createTable(TableName.CertificateCleanupConfig, (tb) => {
    tb.uuid("id", { primaryKey: true }).defaultTo(trx.fn.uuid());
    tb.string("projectId").notNullable().unique();
    tb.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
    tb.boolean("isEnabled").notNullable().defaultTo(false);
    tb.integer("postExpiryRetentionDays").notNullable().defaultTo(3);
    tb.boolean("skipCertsWithActiveSyncs").notNullable().defaultTo(true);
    tb.string("lastRunStatus");
    tb.datetime("lastRunAt");
    tb.integer("lastRunCertsDeleted").notNullable().defaultTo(0);
    tb.text("lastRunMessage");
    tb.timestamps(true, true, true);
  });
  await createOnUpdateTrigger(trx, TableName.CertificateCleanupConfig);
}

// SHARE UPDATE EXCLUSIVE, which lets writes go on, also while it is waited for. A lock_timeout here would only leave an
// invalid index behind, which ensureIndex rebuilds on the next run.
async function buildIndex(knex: Knex): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    await ensureIndex({ client, name: INDEX_NAME, createSql: CREATE_INDEX_SQL, waitMs: WAIT_FOR_BUILD_MS });
  } finally {
    await knex.client.releaseConnection(client);
  }
}

export const IN_TRANSACTION_MESSAGE =
  "Migration 20260316124623 must not run inside a transaction block: it uses CREATE/DROP INDEX CONCURRENTLY, which " +
  "PostgreSQL forbids inside transactions. Configure the migration runner to apply this migration with transaction: false " +
  "(autocommit) before re-running.";

// A runner that ignores `config` hands over a transaction. Knex marks one it opened itself; the database still reports one
// that was opened some other way once it has written.
async function refuseTransaction(knex: Knex): Promise<void> {
  const { rows } = await knex.raw(`SELECT txid_current_if_assigned() IS NOT NULL AS in_txn`);
  if (knex.isTransaction || rows[0].in_txn) throw new Error(IN_TRANSACTION_MESSAGE);
}

export async function up(knex: Knex): Promise<void> {
  await refuseTransaction(knex);
  await briefly(knex, createCleanupConfig);
  await buildIndex(knex);
}

// The concurrent drop lets writes go on. Dropping the table takes ACCESS EXCLUSIVE on it and SHARE ROW EXCLUSIVE on
// projects, for a change to the catalog only.
export async function down(knex: Knex): Promise<void> {
  await refuseTransaction(knex);
  await briefly(knex, async (trx) => {
    if (!(await trx.schema.hasTable(TableName.CertificateCleanupConfig))) return;
    await dropOnUpdateTrigger(trx, TableName.CertificateCleanupConfig);
    await trx.schema.dropTableIfExists(TableName.CertificateCleanupConfig);
  });
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}"`);
}
