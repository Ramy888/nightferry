import type { Knex } from "knex";
import { defaultSleep, errorCode } from "../../src/rehearsal/db.ts";

/** Writes queue behind a strong lock that is waiting, so it may wait only this long at a time. */
const STRONG_LOCK_MS = 100;
/** Writes do not queue behind VALIDATE. Past the default deadlock_timeout of 1 s, Postgres cancels an autovacuum in its way. */
const VALIDATE_LOCK_MS = 5_000;
const ATTEMPTS = 600;
const PAUSE_MS = 500;
const RETRYABLE = new Set(["55P03", "40P01"]);

/** Runs `work` in a transaction that gives up soon on a lock it cannot get, and tries again later. */
export async function withShortWaits<T>(knex: Knex, work: (trx: Knex) => Promise<T>, lockMs = STRONG_LOCK_MS): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await knex.transaction(async (trx) => {
        await trx.raw(`SET LOCAL lock_timeout = '${lockMs}ms'`);
        return work(trx);
      });
    } catch (error) {
      if (!RETRYABLE.has(errorCode(error) ?? "") || attempt >= ATTEMPTS) throw error;
      await defaultSleep(PAUSE_MS);
    }
  }
}

/** Adds a constraint that old rows are checked against only afterwards, unless an interrupted run has added it already. */
export async function ensureConstraint(knex: Knex, table: string, name: string, definition: string): Promise<void> {
  await withShortWaits(knex, async (trx) => {
    const found = await trx.raw("SELECT 1 FROM pg_constraint WHERE conrelid = ?::regclass AND conname = ?", [table, name]);
    if (found.rowCount === 0) await trx.raw(`ALTER TABLE ?? ADD CONSTRAINT ?? ${definition} NOT VALID`, [table, name]);
  });
}

export async function validateConstraint(knex: Knex, table: string, name: string): Promise<void> {
  await withShortWaits(knex, async (trx) => void (await trx.raw("ALTER TABLE ?? VALIDATE CONSTRAINT ??", [table, name])), VALIDATE_LOCK_MS);
}
