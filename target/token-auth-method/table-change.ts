import type { Knex } from "knex";

import { defaultSleep, errorCode } from "../../src/rehearsal/db.ts";

// Writes queue behind a table lock that waits, so it gives up soon and tries again.
const TABLE_LOCK_TIMEOUT_MS = 50;
// Longer than Postgres's deadlock_timeout, after which a waiting session makes an autovacuum give way.
const MAINTENANCE_LOCK_TIMEOUT_MS = 10_000;

export const ATTEMPTS = 60;
export const RETRY_PAUSE_MS = 500;
const RETRYABLE = new Set(["55P03", "40P01"]);

export const setLockTimeout = (trx: Knex.Transaction, ms: number) => trx.raw(`SET LOCAL lock_timeout = '${ms}ms'`);

/** Runs `work` in a short transaction of its own, again when it lost out on a lock. */
export async function inTransaction<T>(knex: Knex, work: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await knex.transaction(work);
    } catch (error) {
      if (attempt >= ATTEMPTS || !RETRYABLE.has(errorCode(error) ?? "")) throw error;
      await defaultSleep(RETRY_PAUSE_MS);
    }
  }
}

/**
 * Changes the definition of `table`. Every call is a transaction of its own. Its first lock lets writes through and keeps
 * autovacuum out of the way of the second.
 */
export const changeTable = (knex: Knex, table: string, change: (trx: Knex.Transaction) => Promise<void>): Promise<void> =>
  inTransaction(knex, async (trx) => {
    // Otherwise the commit keeps the table locked until the disk has the log. A crash can only undo steps that a new run
    // repeats: Knex records the migration in a later commit, which does wait, and so for everything before it.
    await trx.raw("SET LOCAL synchronous_commit = off");
    await setLockTimeout(trx, MAINTENANCE_LOCK_TIMEOUT_MS);
    await trx.raw(`LOCK TABLE "${table}" IN SHARE UPDATE EXCLUSIVE MODE`);
    await setLockTimeout(trx, TABLE_LOCK_TIMEOUT_MS);
    await change(trx);
  });
