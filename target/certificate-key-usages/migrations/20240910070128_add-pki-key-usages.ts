import type { Knex } from "knex";

import { defaultSleep, errorCode } from "../../../src/rehearsal/db.ts";
import { TableName } from "../../tables.ts";
import { CertKeyUsage } from "../certificate-types.ts";

// In one transaction the locks on both tables would be held together, and could deadlock with a writer.
export const config = { transaction: false };

/** The SQL for what a key may be used for when the release that stored the row did not say. */
const USAGES = {
  keyUsages: `ARRAY['${CertKeyUsage.DIGITAL_SIGNATURE}', '${CertKeyUsage.KEY_ENCIPHERMENT}']::text[]`,
  extendedKeyUsages: "ARRAY[]::text[]",
};

const FILL_FUNCTION = "fill_key_usages";
const triggerOn = (table: string): string => `${table}_keyUsages`;

// Writes queue behind a strong lock that is being waited for, so the wait is short and repeated.
const LOCK_TIMEOUT_MS = 50;
const LOCK_RETRY_MS = 250;
const LOCK_ATTEMPTS = 200;

const LOCK_NOT_AVAILABLE = "55P03";
const DEADLOCK_DETECTED = "40P01";

/**
 * Runs the statements with a lock timeout, again when they could not get their lock in time.
 * Postgres runs what arrives in one message as one transaction, so no lock is held while a reply travels.
 */
async function withLockTimeout(knex: Knex, statements: string[]): Promise<void> {
  const sql = [`SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`, ...statements].join(";\n");
  for (let attempt = 1; ; attempt++) {
    try {
      await knex.raw(sql);
      return;
    } catch (error) {
      const code = errorCode(error);
      const retryable = code === LOCK_NOT_AVAILABLE || code === DEADLOCK_DETECTED;
      if (!retryable || attempt >= LOCK_ATTEMPTS) throw error;
      await defaultSleep(LOCK_RETRY_MS);
    }
  }
}

async function createFillFunction(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${FILL_FUNCTION}() RETURNS TRIGGER AS $$
    BEGIN
      NEW."keyUsages" = COALESCE(NEW."keyUsages", ${USAGES.keyUsages});
      NEW."extendedKeyUsages" = COALESCE(NEW."extendedKeyUsages", ${USAGES.extendedKeyUsages});
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
}

/**
 * Adds the missing columns and the trigger together, so that no write falls between them.
 * Postgres keeps a constant default in the catalog for the rows that exist, without rewriting them, and
 * they keep that value when the default is dropped.
 */
async function addUsages(knex: Knex, table: string): Promise<void> {
  const statements: string[] = [];
  for (const [column, value] of Object.entries(USAGES)) {
    if (await knex.schema.hasColumn(table, column)) continue;
    statements.push(
      `ALTER TABLE "${table}" ADD COLUMN "${column}" text[] DEFAULT ${value}`,
      `ALTER TABLE "${table}" ALTER COLUMN "${column}" DROP DEFAULT`,
    );
  }
  statements.push(
    `CREATE OR REPLACE TRIGGER "${triggerOn(table)}" BEFORE INSERT OR UPDATE ON "${table}"
     FOR EACH ROW EXECUTE FUNCTION ${FILL_FUNCTION}()`,
  );
  await withLockTimeout(knex, statements);
}

/** Removes the trigger and the columns together: without the columns the trigger would fail every write. */
const dropUsages = (knex: Knex, table: string): Promise<void> =>
  withLockTimeout(knex, [
    `DROP TRIGGER IF EXISTS "${triggerOn(table)}" ON "${table}"`,
    ...Object.keys(USAGES).map((column) => `ALTER TABLE "${table}" DROP COLUMN IF EXISTS "${column}"`),
  ]);

export async function up(knex: Knex): Promise<void> {
  await createFillFunction(knex);
  await addUsages(knex, TableName.CertificateTemplate);
  await addUsages(knex, TableName.Certificate);
}

export async function down(knex: Knex): Promise<void> {
  await dropUsages(knex, TableName.Certificate);
  await dropUsages(knex, TableName.CertificateTemplate);
  await knex.raw(`DROP FUNCTION IF EXISTS ${FILL_FUNCTION}()`);
}
