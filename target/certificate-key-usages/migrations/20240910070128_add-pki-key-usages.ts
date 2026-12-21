import type { Knex } from "knex";

import { briefly } from "../../certificates/online.ts";
import { createDefaults, dropDefaults, fillUsages, USAGE_TABLES } from "../online.ts";

// Every step commits on its own, so no lock outlives its step, and every step can run again after an interruption. A
// step that needs a strong lock waits at most 100 ms for it, lets the queued writes through and tries again. No step
// holds a lock on one table while it waits for the other, which is what deadlocked with issue-certificate.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  for (const { table } of USAGE_TABLES) {
    for (const column of ["keyUsages", "extendedKeyUsages"]) {
      // ACCESS EXCLUSIVE, for a change to the catalog only: a nullable column without a default rewrites no row.
      await briefly(knex, (trx) => trx.raw(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${column}" text[]`));
    }
  }
  // Before the backfill, so that no row the running release writes meanwhile is missed.
  await createDefaults(knex);
  // Locks one batch of rows at a time.
  for (const usages of USAGE_TABLES) await fillUsages(knex, usages);
}

// Leaves the columns and their usages in place: no migration here drops a column. The running release goes on without
// the triggers, as it did before.
export async function down(knex: Knex): Promise<void> {
  await dropDefaults(knex);
}
