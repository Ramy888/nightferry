import type { Knex } from "knex";

import { runBackfill } from "../../../src/backfill/backfill.ts";
import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { close, connect } from "../../../src/rehearsal/db.ts";
import { connectionUrl, withShortLock } from "../online.ts";
import { TableName } from "../src/schema.ts";

// CREATE INDEX CONCURRENTLY cannot run in a transaction, and one transaction would hold its locks to the end. Every step
// can therefore be repeated: a run that was interrupted is simply run again.
export const config = { transaction: false };

const CONFIGS = TableName.PkiApiEnrollmentConfig;
const CERTIFICATES = TableName.Certificate;
const SYNC = "trg_sync_config_auto_renew_days";
const BACKFILL_ID = "certificates-renew-before-days";
const BACKFILL_VIEW = "pki_api_enrollment_configs_backfill";
const INDEX_WAIT_MS = 10 * 60 * 1000;

const SELF_REFERENCES = ["renewedFromCertificateId", "renewedByCertificateId"];
const INDEXED = [...SELF_REFERENCES, "renewBeforeDays"];
const CERTIFICATE_COLUMNS = {
  renewBeforeDays: "integer",
  renewedFromCertificateId: "uuid",
  renewedByCertificateId: "uuid",
  renewalError: "text",
  keyAlgorithm: "varchar(255)",
  signatureAlgorithm: "varchar(255)"
};

// The names Knex gave them in the original migration, so a later one that drops them by column still finds them.
const foreignKeyName = (column: string) => `${CERTIFICATES}_${column.toLowerCase()}_foreign`;
const indexName = (column: string) => `${CERTIFICATES}_${column.toLowerCase()}_index`;

// An update carries the old value of the column it does not name, so the column that changed is the one that was written.
// Filling the new column is not a change to the setting: it keeps "updatedAt". For that this trigger has to run after
// "pki_api_enrollment_configs_updatedAt", and Postgres runs triggers in the order of their names.
const SYNC_FUNCTION = `
  CREATE OR REPLACE FUNCTION ${SYNC}() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      NEW."renewBeforeDays" := COALESCE(NEW."renewBeforeDays", NEW."autoRenewDays");
      NEW."autoRenewDays" := NEW."renewBeforeDays";
    ELSIF NEW."renewBeforeDays" IS DISTINCT FROM OLD."renewBeforeDays" THEN
      IF OLD."renewBeforeDays" IS NULL AND NEW."renewBeforeDays" = OLD."autoRenewDays" THEN
        NEW."updatedAt" := OLD."updatedAt";
      END IF;
      NEW."autoRenewDays" := NEW."renewBeforeDays";
    ELSE
      NEW."renewBeforeDays" := NEW."autoRenewDays";
    END IF;
    RETURN NEW;
  END $$`;

// `runBackfill` walks a bigint key and this table has a uuid, so it goes through a view that adds a hash of the id. Two
// ids with the same hash are safe: a batch takes every row up to its last key.
async function fillRenewBeforeDays(knex: Knex, url: string): Promise<void> {
  await knex.raw(`
    CREATE OR REPLACE VIEW "${BACKFILL_VIEW}" AS
    SELECT hashtextextended("id"::text, 0) AS "batchKey", "autoRenewDays", "renewBeforeDays" FROM "${CONFIGS}"`);
  await runBackfill({
    url,
    plan: {
      id: BACKFILL_ID,
      table: BACKFILL_VIEW,
      key: "batchKey",
      set: `"renewBeforeDays" = "autoRenewDays"`,
      where: `"renewBeforeDays" IS NULL AND "autoRenewDays" IS NOT NULL`,
      batchSize: 1000
    }
  });
  await knex.raw(`DROP VIEW IF EXISTS "${BACKFILL_VIEW}"`);
}

async function addSelfReference(knex: Knex, column: string): Promise<void> {
  const name = foreignKeyName(column);
  const existing = await knex("pg_constraint")
    .whereRaw(`conrelid = '"${CERTIFICATES}"'::regclass`)
    .where({ conname: name })
    .first("oid");
  if (existing) return;
  await withShortLock(knex, [
    `ALTER TABLE "${CERTIFICATES}" ADD CONSTRAINT "${name}" FOREIGN KEY ("${column}")
     REFERENCES "${CERTIFICATES}" ("id") ON DELETE SET NULL NOT VALID`
  ]);
}

async function buildIndexes(url: string): Promise<void> {
  const client = await connect(url);
  try {
    for (const column of INDEXED) {
      const name = indexName(column);
      await ensureIndex({
        client,
        name,
        createSql: `CREATE INDEX CONCURRENTLY "${name}" ON "${CERTIFICATES}" ("${column}")`,
        waitMs: INDEX_WAIT_MS
      });
    }
  } finally {
    await close(client);
  }
}

export async function up(knex: Knex): Promise<void> {
  const url = connectionUrl(knex);

  // The rename broke the running release with 42703. Now both columns exist, and the trigger is there before the rows are
  // filled, so no write gets in between without being copied.
  await withShortLock(knex, [`ALTER TABLE "${CONFIGS}" ADD COLUMN IF NOT EXISTS "renewBeforeDays" integer`]);
  await knex.raw(SYNC_FUNCTION);
  await withShortLock(knex, [
    `CREATE OR REPLACE TRIGGER ${SYNC} BEFORE INSERT OR UPDATE ON "${CONFIGS}" FOR EACH ROW EXECUTE FUNCTION ${SYNC}()`
  ]);
  await fillRenewBeforeDays(knex, url);

  // Issuing and revoking waited for the columns, the keys and the indexes together. Now each strong lock is held only for
  // a change to the catalog; checking the keys and building the indexes let writes through.
  const columns = Object.entries(CERTIFICATE_COLUMNS).map(([name, type]) => `ADD COLUMN IF NOT EXISTS "${name}" ${type}`);
  await withShortLock(knex, [`ALTER TABLE "${CERTIFICATES}" ${columns.join(", ")}`]);
  for (const column of SELF_REFERENCES) await addSelfReference(knex, column);
  for (const column of SELF_REFERENCES) {
    await knex.raw(`ALTER TABLE "${CERTIFICATES}" VALIDATE CONSTRAINT "${foreignKeyName(column)}"`);
  }
  await buildIndexes(url);
}

// For when the next release is withdrawn and no longer runs: it removes the columns that release writes.
export async function down(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(CONFIGS, "autoRenewDays"))) {
    throw new Error(`${CONFIGS} has no autoRenewDays any more, so renewBeforeDays holds the only copy of the setting`);
  }

  for (const column of INDEXED) await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${indexName(column)}"`);
  const constraints = SELF_REFERENCES.map((column) => `DROP CONSTRAINT IF EXISTS "${foreignKeyName(column)}"`);
  const columns = Object.keys(CERTIFICATE_COLUMNS).map((name) => `DROP COLUMN IF EXISTS "${name}"`);
  await withShortLock(knex, [`ALTER TABLE "${CERTIFICATES}" ${[...constraints, ...columns].join(", ")}`]);

  // Otherwise the next `up` would take the rows for filled already.
  if (await knex.schema.hasTable("nightferry_backfill")) {
    await knex("nightferry_backfill").where({ id: BACKFILL_ID }).del();
  }
  await withShortLock(knex, [
    `DROP VIEW IF EXISTS "${BACKFILL_VIEW}"`,
    `DROP TRIGGER IF EXISTS ${SYNC} ON "${CONFIGS}"`,
    `DROP FUNCTION IF EXISTS ${SYNC}()`,
    `ALTER TABLE "${CONFIGS}" DROP COLUMN IF EXISTS "renewBeforeDays"`
  ]);
}
