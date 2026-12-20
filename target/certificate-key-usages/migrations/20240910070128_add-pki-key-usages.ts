import type { Knex } from "knex";

import { defaultSleep, errorCode } from "../../../src/rehearsal/db.ts";
import { TableName } from "../../tables.ts";
import { CertKeyUsage } from "../certificate-types.ts";

// In one transaction every lock would be held until the last row is filled.
export const config = { transaction: false };

const TABLES = [TableName.CertificateTemplate, TableName.Certificate];

/** The SQL for what a key may be used for when the release that stored the row did not say. */
const USAGES = {
  keyUsages: `ARRAY['${CertKeyUsage.DIGITAL_SIGNATURE}', '${CertKeyUsage.KEY_ENCIPHERMENT}']::text[]`,
  extendedKeyUsages: "ARRAY[]::text[]",
};
const COLUMNS = Object.keys(USAGES);

const FILL_FUNCTION = "fill_certificate_key_usages";
const triggerOn = (table: string): string => `${table}_keyUsages`;

// Writes queue behind a strong lock that is being waited for, so the wait is short and repeated.
const LOCK_TIMEOUT_MS = 50;
const LOCK_RETRY_MS = 250;
const LOCK_ATTEMPTS = 200;

const LOCK_NOT_AVAILABLE = "55P03";
const DEADLOCK_DETECTED = "40P01";

const BATCH_SIZE = 1000;
const PAGES_PER_STEP = 100;

/**
 * Runs the statements with a lock timeout, again when they could not get their lock in time.
 * Postgres runs what arrives in one message as one transaction, so no lock is held while a reply travels.
 */
async function withLockTimeout(knex: Knex, ...statements: string[]): Promise<void> {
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

/**
 * Adds each column with its usages as the default, which Postgres gives to the rows that exist without writing them.
 * They keep it when the default is dropped, which is in the same transaction: upstream's columns have none.
 */
async function addColumns(knex: Knex, table: string): Promise<void> {
  for (const [column, value] of Object.entries(USAGES)) {
    if (await knex.schema.hasColumn(table, column)) continue;
    await withLockTimeout(
      knex,
      knex.schema.alterTable(table, (t) => void t.specificType(column, "text[]").defaultTo(knex.raw(value))).toString(),
      `ALTER TABLE "${table}" ALTER COLUMN "${column}" DROP DEFAULT`,
    );
  }
}

async function dropColumns(knex: Knex, table: string): Promise<void> {
  for (const column of COLUMNS) {
    if (!(await knex.schema.hasColumn(table, column))) continue;
    await withLockTimeout(knex, knex.schema.alterTable(table, (t) => void t.dropColumn(column)).toString());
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

const createFillTrigger = (knex: Knex, table: string): Promise<void> =>
  withLockTimeout(
    knex,
    `CREATE OR REPLACE TRIGGER "${triggerOn(table)}" BEFORE INSERT OR UPDATE ON "${table}"
     FOR EACH ROW EXECUTE FUNCTION ${FILL_FUNCTION}()`,
  );

async function countPages(knex: Knex, table: string): Promise<number> {
  const { rows } = await knex.raw<{ rows: { pages: number }[] }>(
    "SELECT (pg_relation_size(?::regclass) / current_setting('block_size')::int)::float8 AS pages",
    [`"${table}"`],
  );
  return rows[0]!.pages;
}

/** Fills at most one batch of the rows in the pages from `page` on, and tells how many it found. */
async function fillBatch(knex: Knex, table: string, page: number): Promise<number> {
  const { rows } = await knex.raw<{ rows: { place: string }[] }>(
    `SELECT ctid::text AS place FROM "${table}"
     WHERE ctid >= ?::tid AND ctid < ?::tid AND ("keyUsages" IS NULL OR "extendedKeyUsages" IS NULL)
     LIMIT ${BATCH_SIZE}`,
    [`(${page},0)`, `(${page + PAGES_PER_STEP},0)`],
  );
  if (rows.length === 0) return 0;
  const places = rows.map(({ place }) => `"${place}"`).join(",");
  // A row that a writer has moved since is not found here, and the trigger has filled it.
  await withLockTimeout(
    knex,
    `UPDATE "${table}"
     SET ${Object.entries(USAGES).map(([column, value]) => `"${column}" = COALESCE("${column}", ${value})`).join(", ")}
     WHERE ctid = ANY('{${places}}'::tid[]) AND ("keyUsages" IS NULL OR "extendedKeyUsages" IS NULL)`,
  );
  return rows.length;
}

/**
 * Fills what was written between the columns and the trigger, which is all in the pages the table has now.
 * Not `runBackfill`, whose key must be an integer: these tables have only a uuid. Batches in the order of random uuids
 * would each touch a thousand pages, so these follow the pages. Progress needs no record: filled rows are skipped.
 */
async function backfill(knex: Knex, table: string): Promise<void> {
  const pages = await countPages(knex, table);
  for (let page = 0; page < pages; page += PAGES_PER_STEP) {
    let found: number;
    do {
      const started = performance.now();
      found = await fillBatch(knex, table, page);
      // Resting as long as it worked leaves the disk to the app half of the time.
      await defaultSleep(performance.now() - started);
    } while (found === BATCH_SIZE);
  }
}

export async function up(knex: Knex): Promise<void> {
  for (const table of TABLES) await addColumns(knex, table);
  await createFillFunction(knex);
  // Before the backfill, so that no write can leave a row empty behind it.
  for (const table of TABLES) await createFillTrigger(knex, table);
  for (const table of TABLES) await backfill(knex, table);
}

export async function down(knex: Knex): Promise<void> {
  // The triggers go first: without the columns they would fail every write.
  for (const table of TABLES) await withLockTimeout(knex, `DROP TRIGGER IF EXISTS "${triggerOn(table)}" ON "${table}"`);
  await knex.raw(`DROP FUNCTION IF EXISTS ${FILL_FUNCTION}()`);
  for (const table of TABLES) await dropColumns(knex, table);
}
