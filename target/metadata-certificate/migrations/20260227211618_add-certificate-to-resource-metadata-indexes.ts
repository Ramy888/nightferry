import type { Knex } from "knex";

import { buildIndexes, dropIndexes } from "../online.ts";

// CONCURRENTLY, which Postgres refuses inside a transaction.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  await buildIndexes(knex);
}

export async function down(knex: Knex): Promise<void> {
  await dropIndexes(knex);
}
