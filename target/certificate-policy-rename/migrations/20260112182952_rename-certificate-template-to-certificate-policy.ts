import type { Knex } from "knex";

import { collapse, expand, NEW, OLD } from "../online.ts";

// Renames nothing: `pki_certificate_policies` and `certificatePolicyId` come beside the old table and column, and
// triggers keep both equal while both releases run. Every step commits on its own, so no lock outlives its step, and a
// step that needs a strong lock waits at most 100 ms for it, lets the queued writes through and tries again. The old
// names go in `contract/`.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  await expand(knex, OLD, NEW);
}

// Takes away only what `up` added. The triggers wrote every change of the next release into the old table and column too,
// so nothing is lost.
export async function down(knex: Knex): Promise<void> {
  await collapse(knex, NEW);
}
