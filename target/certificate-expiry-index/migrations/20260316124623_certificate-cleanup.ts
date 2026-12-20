import type { Knex } from "knex";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { CertificateTableName as TableName } from "../../certificate-slice.ts";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../../triggers.ts";

const INDEX = "idx_certificates_not_after";
const BUILD_WAIT_MS = 10 * 60 * 1000;

// An index cannot be built or dropped concurrently inside a transaction.
export const config = { transaction: false };

// Writes to `projects` queue behind a lock this waits for, so it gives up early and can be run again.
const limitLockWait = (knex: Knex) => knex.raw("SET LOCAL lock_timeout = '200ms'");

async function createCleanupConfig(knex: Knex): Promise<void> {
  await limitLockWait(knex);
  if (!(await knex.schema.hasTable(TableName.CertificateCleanupConfig))) {
    await knex.schema.createTable(TableName.CertificateCleanupConfig, (tb) => {
      tb.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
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

    await createOnUpdateTrigger(knex, TableName.CertificateCleanupConfig);
  }
}

async function dropCleanupConfig(knex: Knex): Promise<void> {
  await limitLockWait(knex);
  await dropOnUpdateTrigger(knex, TableName.CertificateCleanupConfig);
  await knex.schema.dropTableIfExists(TableName.CertificateCleanupConfig);
}

export async function up(knex: Knex): Promise<void> {
  await knex.transaction(createCleanupConfig);

  const client = await knex.client.acquireConnection();
  try {
    await ensureIndex({
      client,
      name: INDEX,
      createSql: `CREATE INDEX CONCURRENTLY "${INDEX}" ON "${TableName.Certificate}" ("notAfter")`,
      waitMs: BUILD_WAIT_MS
    });
  } finally {
    await knex.client.releaseConnection(client);
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.transaction(dropCleanupConfig);

  const indexExists = await knex.raw(`SELECT 1 FROM pg_indexes WHERE tablename = ? AND indexname = ?`, [
    TableName.Certificate,
    INDEX
  ]);
  if (indexExists.rows.length > 0) {
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${INDEX}"`);
  }
}
