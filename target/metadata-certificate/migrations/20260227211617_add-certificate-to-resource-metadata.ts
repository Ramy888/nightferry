import type { Knex } from "knex";

import { addColumns } from "../online.ts";

// Only the columns. The indexes and foreign keys of upstream's migration follow in the next three files, each of which
// commits on its own, so no lock outlives its step.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  await addColumns(knex);
}

export async function down(): Promise<void> {
  // Keeps the columns and whatever was written to them, where upstream dropped them: no table or column is dropped, and
  // `up` can run again on what is left. Neither release needs them gone.
}
