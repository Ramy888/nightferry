import type { Knex } from "knex";

import { defaultSleep, errorCode } from "../../src/rehearsal/db.ts";

const RETRYABLE = new Set(["55P03", "40P01"]);

export interface RetryOptions {
  attempts?: number;
  pauseMs?: number;
}

/**
 * Runs the statements on `table` in one short transaction, and again when a lock could not be had in time.
 * Writes queue behind a strong lock that is waited for, so each attempt waits only briefly.
 */
export async function changeTable(
  knex: Knex,
  table: string,
  statements: readonly string[],
  { attempts = 40, pauseMs = 250 }: RetryOptions = {},
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await knex.transaction(async (trx) => {
        // Autovacuum gives way only to a session that waits for longer than deadlock_timeout, 1 s by default.
        // This lock makes it give way and lets writes through, so the strong lock need not wait for it.
        await trx.raw("SET LOCAL lock_timeout = '5s'");
        await trx.raw("LOCK TABLE ?? IN SHARE UPDATE EXCLUSIVE MODE", [table]);
        await trx.raw("SET LOCAL lock_timeout = '200ms'");
        for (const statement of statements) await trx.raw(statement);
      });
      return;
    } catch (error) {
      if (!RETRYABLE.has(errorCode(error) ?? "") || attempt >= attempts) throw error;
      await defaultSleep(pauseMs);
    }
  }
}

/** The URL of the database `knex` is connected to, for helpers that open a connection of their own. */
export function connectionUrl(knex: Knex): string {
  const { database, password, ...settings } = knex.client.connectionSettings as Record<string, unknown>;
  const url = new URL(`postgres:///${encodeURIComponent(String(database))}`);
  // Knex hides the password from enumeration, so it is not among the other settings.
  for (const [name, value] of Object.entries({ ...settings, password })) {
    if (["string", "number", "boolean"].includes(typeof value)) url.searchParams.set(name, String(value));
  }
  return url.toString();
}
