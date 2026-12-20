import type { Knex } from "knex";

import { defaultSleep, errorCode } from "../../../src/rehearsal/db.ts";
import { TableName } from "../../tables.ts";
import { CertKeyUsage } from "../certificate-types.ts";

// In one transaction every lock would be held until the last row is filled.
export const config = { transaction: false };

const TABLES = [
  { table: TableName.CertificateTemplate, batchSize: 100 },
  { table: TableName.Certificate, batchSize: 1000 },
];

/** The SQL for what a key may be used for when the release that stored the row did not say. */
const USAGES = {
  keyUsages: `ARRAY['${CertKeyUsage.DIGITAL_SIGNATURE}', '${CertKeyUsage.KEY_ENCIPHERMENT}']::text[]`,
  extendedKeyUsages: "ARRAY[]::text[]",
};
const COLUMNS = Object.keys(USAGES);

const FILL_FUNCTION = "fill_key_usages";
const triggerOn = (table: string): string => `${table}_keyUsages`;

// Writes queue behind a strong lock that is being waited for, so the wait is short and repeated.
const LOCK_TIMEOUT_MS = 100;
const LOCK_RETRY_MS = 250;
const LOCK_ATTEMPTS = 200;
const BATCH_PAUSE_MS = 20;

const LOCK_NOT_AVAILABLE = "55P03";
const DEADLOCK_DETECTED = "40P01";

/** Runs `work` in a short transaction of its own, again when it could not get its locks in time. */
async function withLockTimeout(knex: Knex, work: (trx: Knex.Transaction) => PromiseLike<unknown>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await knex.transaction(async (trx) => {
        await trx.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
        await work(trx);
      });
      return;
    } catch (error) {
      const code = errorCode(error);
      const retryable = code === LOCK_NOT_AVAILABLE || code === DEADLOCK_DETECTED;
      if (!retryable || attempt >= LOCK_ATTEMPTS) throw error;
      await defaultSleep(LOCK_RETRY_MS);
    }
  }
}

async function addColumns(knex: Knex, table: string): Promise<void> {
  for (const column of COLUMNS) {
    if (await knex.schema.hasColumn(table, column)) continue;
    await withLockTimeout(knex, (trx) => trx.schema.alterTable(table, (t) => void t.specificType(column, "text[]")));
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
  withLockTimeout(knex, (trx) =>
    trx.raw(`
      CREATE OR REPLACE TRIGGER "${triggerOn(table)}"
      BEFORE INSERT OR UPDATE ON "${table}"
      FOR EACH ROW
      EXECUTE FUNCTION ${FILL_FUNCTION}()
    `),
  );

/** The id that ends the batch after `after`; undefined when fewer rows than a whole batch are left. */
async function endOfBatch(knex: Knex, table: string, after: string | undefined, batchSize: number): Promise<string | undefined> {
  const ids = knex(table).orderBy("id").offset(batchSize - 1).limit(1);
  if (after !== undefined) ids.where("id", ">", after);
  const [last] = await ids.pluck<string[]>("id");
  return last;
}

// Not `runBackfill`, whose key must be an integer: these tables have only a uuid.
// It keeps no progress, because a run after an interrupted one skips the rows that are filled.
async function backfill(knex: Knex, table: string, batchSize: number): Promise<void> {
  let after: string | undefined;
  do {
    const start = after;
    const end = await endOfBatch(knex, table, start, batchSize);
    await withLockTimeout(knex, async (trx) => {
      const rows = trx(table).where((b) => void b.whereNull("keyUsages").orWhereNull("extendedKeyUsages"));
      if (start !== undefined) rows.where("id", ">", start);
      if (end !== undefined) rows.where("id", "<=", end);
      await rows.update(Object.fromEntries(Object.entries(USAGES).map(([column, sql]) => [column, trx.raw(`COALESCE("${column}", ${sql})`)])));
    });
    after = end;
    await defaultSleep(BATCH_PAUSE_MS);
  } while (after !== undefined);
}

export async function up(knex: Knex): Promise<void> {
  for (const { table } of TABLES) await addColumns(knex, table);
  // Before the backfill, so that no write can leave a row empty behind it.
  await createFillFunction(knex);
  for (const { table } of TABLES) await createFillTrigger(knex, table);
  for (const { table, batchSize } of TABLES) await backfill(knex, table, batchSize);
}

export async function down(knex: Knex): Promise<void> {
  // The triggers go first: without the columns they would fail every write.
  for (const { table } of TABLES) {
    await withLockTimeout(knex, (trx) => trx.raw(`DROP TRIGGER IF EXISTS "${triggerOn(table)}" ON "${table}"`));
  }
  await knex.raw(`DROP FUNCTION IF EXISTS ${FILL_FUNCTION}()`);
  for (const { table } of TABLES) {
    for (const column of COLUMNS) {
      if (!(await knex.schema.hasColumn(table, column))) continue;
      await withLockTimeout(knex, (trx) => trx.schema.alterTable(table, (t) => void t.dropColumn(column)));
    }
  }
}
