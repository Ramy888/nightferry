import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { briefly, copyRenewalDays, syncRenewalDays } from "../online.ts";
import { TableName } from "../src/schema.ts";

// Every step commits on its own, so no lock outlives its step, and every step can run again after an interruption.
// Postgres also refuses CREATE INDEX CONCURRENTLY inside a transaction.
//
// To check it under load, run the app's writes with lock_timeout = '250ms' and a statement_timeout: create-api-config,
// update-api-config, issue-certificate and revoke-certificate must not fail. Afterwards no API config may have an
// "autoRenewDays" that is distinct from its "renewBeforeDays".
export const config = { transaction: false };

// The names Knex gave these in upstream's migration, so that the schema stays the same.
const INDEXES = [
  { name: "certificates_renewedfromcertificateid_index", column: "renewedFromCertificateId" },
  { name: "certificates_renewedbycertificateid_index", column: "renewedByCertificateId" },
  { name: "certificates_renewbeforedays_index", column: "renewBeforeDays" }
];
const FOREIGN_KEYS = [
  { name: "certificates_renewedfromcertificateid_foreign", column: "renewedFromCertificateId" },
  { name: "certificates_renewedbycertificateid_foreign", column: "renewedByCertificateId" }
];

// A build whose migration was killed can still be running in the database.
const WAIT_FOR_BUILD_MS = 10 * 60_000;

// Weak locks that let writes go on, also while they are waited for. A lock_timeout here would only leave an invalid
// index behind.
async function buildIndexes(knex: Knex): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    for (const { name, column } of INDEXES) {
      await ensureIndex({
        client,
        name,
        createSql: `CREATE INDEX CONCURRENTLY "${name}" ON "${TableName.Certificate}" ("${column}")`,
        waitMs: WAIT_FOR_BUILD_MS
      });
    }
  } finally {
    await knex.client.releaseConnection(client);
  }
}

// Also finishes a key that an interrupted run left NOT VALID: only adding it is skipped when it exists, never validating.
async function ensureForeignKey(knex: Knex, name: string, column: string): Promise<void> {
  // SHARE ROW EXCLUSIVE on certificates, which blocks writes, but only for a change to the catalog: NOT VALID reads no row.
  await briefly(knex, async (trx) => {
    const { rows } = await trx.raw<{ rows: unknown[] }>(
      "SELECT 1 FROM pg_constraint WHERE conrelid = ?::regclass AND conname = ?",
      [TableName.Certificate, name]
    );
    if (rows.length > 0) return;
    await trx.raw(`
      ALTER TABLE "${TableName.Certificate}" ADD CONSTRAINT "${name}" FOREIGN KEY ("${column}")
      REFERENCES "${TableName.Certificate}" ("id") ON DELETE SET NULL NOT VALID
    `);
  });
  // SHARE UPDATE EXCLUSIVE on certificates lets writes go on while the rows are read. Does nothing to a valid key.
  await knex.raw(`ALTER TABLE "${TableName.Certificate}" VALIDATE CONSTRAINT "${name}"`);
}

export async function up(knex: Knex): Promise<void> {
  // ACCESS EXCLUSIVE on the small config table, for changes to the catalog only. The column and its trigger come
  // together, so no write of the running release is missed between them.
  await briefly(knex, async (trx) => {
    await trx.raw(
      `ALTER TABLE "${TableName.PkiApiEnrollmentConfig}" ADD COLUMN IF NOT EXISTS "renewBeforeDays" integer`
    );
    await syncRenewalDays(trx);
  });
  // Locks one batch of rows at a time.
  await copyRenewalDays(knex);

  // ACCESS EXCLUSIVE on certificates, for a change to the catalog only: nullable columns without a default rewrite no row.
  await briefly(knex, (trx) =>
    trx.raw(`
      ALTER TABLE "${TableName.Certificate}"
        ADD COLUMN IF NOT EXISTS "renewBeforeDays" integer,
        ADD COLUMN IF NOT EXISTS "renewedFromCertificateId" uuid,
        ADD COLUMN IF NOT EXISTS "renewedByCertificateId" uuid,
        ADD COLUMN IF NOT EXISTS "renewalError" text,
        ADD COLUMN IF NOT EXISTS "keyAlgorithm" varchar(255),
        ADD COLUMN IF NOT EXISTS "signatureAlgorithm" varchar(255)
    `)
  );

  // Before the foreign keys, because deleting a certificate looks for the rows that point at it.
  await buildIndexes(knex);

  for (const { name, column } of FOREIGN_KEYS) await ensureForeignKey(knex, name, column);
}

// Takes away only what `up` added; "autoRenewDays" has held the same days all along.
export async function down(knex: Knex): Promise<void> {
  // ACCESS EXCLUSIVE, for a change to the catalog only, as are the two steps at the end.
  await briefly(knex, async (trx) => {
    for (const { name } of FOREIGN_KEYS) {
      await trx.raw(`ALTER TABLE "${TableName.Certificate}" DROP CONSTRAINT IF EXISTS "${name}"`);
    }
  });
  // Lets writes go on.
  for (const { name } of INDEXES) await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);
  await briefly(knex, (trx) =>
    trx.raw(`
      ALTER TABLE "${TableName.Certificate}"
        DROP COLUMN IF EXISTS "renewBeforeDays",
        DROP COLUMN IF EXISTS "renewedFromCertificateId",
        DROP COLUMN IF EXISTS "renewedByCertificateId",
        DROP COLUMN IF EXISTS "renewalError",
        DROP COLUMN IF EXISTS "keyAlgorithm",
        DROP COLUMN IF EXISTS "signatureAlgorithm"
    `)
  );
  // The trigger names the column, so a write between dropping the one and the other would fail.
  await briefly(knex, async (trx) => {
    const table = TableName.PkiApiEnrollmentConfig;
    await trx.raw(`DROP TRIGGER IF EXISTS sync_pki_api_enrollment_config_renew_days ON "${table}"`);
    await trx.raw("DROP FUNCTION IF EXISTS sync_pki_api_enrollment_config_renew_days()");
    await trx.raw(`ALTER TABLE "${table}" DROP COLUMN IF EXISTS "renewBeforeDays"`);
  });
}
