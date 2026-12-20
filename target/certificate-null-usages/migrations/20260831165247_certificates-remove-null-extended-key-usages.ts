import type { Knex } from "knex";

import { defaultSleep, errorCode } from "../../../src/rehearsal/db.ts";
import { TableName } from "../../tables.ts";

const BATCH_SIZE = 1000;
const BATCH_SLEEP_MS = 50;
// A batch that waits for one certificate keeps the others it changed locked, so it gives up well before a write would suffer.
const LOCK_TIMEOUT_MS = 100;
const MAX_ATTEMPTS = 60;
const LOCK_NOT_AVAILABLE = "55P03";
const DEADLOCK_DETECTED = "40P01";

// Every batch commits on its own, which the transaction Knex puts around a migration would prevent.
export const config = { transaction: false };

async function nextIds(knex: Knex, after?: string): Promise<string[]> {
  const page = knex<{ id: string }>(TableName.Certificate).orderBy("id").limit(BATCH_SIZE);
  if (after !== undefined) void page.where("id", ">", after);
  const rows = await page.select("id");
  return rows.map(({ id }) => id);
}

const removeNulls = (knex: Knex, first: string, last: string): Promise<void> =>
  knex.transaction(async (trx) => {
    await trx.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
    await trx.raw(
      `UPDATE "${TableName.Certificate}" SET "extendedKeyUsages" = array_remove("extendedKeyUsages", NULL::text)
       WHERE "id" BETWEEN ? AND ? AND array_position("extendedKeyUsages", NULL::text) IS NOT NULL`,
      [first, last]
    );
  });

async function removeNullsWithRetries(knex: Knex, first: string, last: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await removeNulls(knex, first, last);
      return;
    } catch (error) {
      const code = errorCode(error);
      const retryable = code === LOCK_NOT_AVAILABLE || code === DEADLOCK_DETECTED;
      if (!retryable || attempt >= MAX_ATTEMPTS) throw error;
      await defaultSleep(BATCH_SLEEP_MS);
    }
  }
}

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.Certificate, "extendedKeyUsages"))) return;

  // `runBackfill` needs an integer key, and the key of this table is a uuid.
  let ids = await nextIds(knex);
  while (ids.length > 0) {
    const last = ids[ids.length - 1]!;
    await removeNullsWithRetries(knex, ids[0]!, last);
    await defaultSleep(BATCH_SLEEP_MS);
    ids = await nextIds(knex, last);
  }
}

export async function down(): Promise<void> {
  // The removed elements carried no value, so there is nothing to restore.
}
