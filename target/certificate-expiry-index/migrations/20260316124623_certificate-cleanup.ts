import { setTimeout as sleep } from "node:timers/promises";
import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { CertificateTableName as TableName } from "../../certificate-slice.ts";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../../triggers.ts";

const INDEX = "idx_certificates_not_after";
const BUILD_WAIT_MS = 10 * 60 * 1000;
const LOCK_NOT_AVAILABLE = "55P03";
const LOCK_ATTEMPTS = 10;
const LOCK_PAUSE_MS = 300;

// An index cannot be built or dropped concurrently inside a transaction.
export const config = { transaction: false };

// Writes to `projects` queue behind a lock this waits for, so it gives up early and can be run again.
// LOCAL: this covers the transaction of the settings table only; `onIndexConnection` sets the limit for the index.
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

// A concurrent build or drop also waits for every older transaction on the table, so one slow one must not end it.
async function retryLockTimeouts(work: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if ((error as { code?: string }).code !== LOCK_NOT_AVAILABLE || attempt === LOCK_ATTEMPTS) throw error;
      await sleep(LOCK_PAUSE_MS);
    }
  }
}

async function onIndexConnection(knex: Knex, work: (client: Client) => Promise<void>): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    await client.query("SET lock_timeout = '200ms'");
    await retryLockTimeouts(() => work(client));
  } finally {
    try {
      await client.query("RESET lock_timeout");
    } finally {
      await knex.client.releaseConnection(client);
    }
  }
}

async function buildIndex(client: Client): Promise<void> {
  await ensureIndex({
    client,
    name: INDEX,
    createSql: `CREATE INDEX CONCURRENTLY "${INDEX}" ON "${TableName.Certificate}" ("notAfter")`,
    waitMs: BUILD_WAIT_MS
  });
}

async function dropIndex(client: Client): Promise<void> {
  const found = await client.query(`SELECT 1 FROM pg_indexes WHERE tablename = $1 AND indexname = $2`, [
    TableName.Certificate,
    INDEX
  ]);
  if (found.rows.length > 0) {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${INDEX}"`);
  }
}

export async function up(knex: Knex): Promise<void> {
  await knex.transaction(createCleanupConfig);
  await onIndexConnection(knex, buildIndex);
}

export async function down(knex: Knex): Promise<void> {
  await onIndexConnection(knex, dropIndex);
  await knex.transaction(dropCleanupConfig);
}
