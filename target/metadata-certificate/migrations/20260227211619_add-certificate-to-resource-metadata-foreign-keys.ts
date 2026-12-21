import type { Knex } from "knex";

import { addForeignKeys, dropForeignKeys } from "../online.ts";

// Every key commits in a transaction of its own with a short lock_timeout.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  await addForeignKeys(knex);
}

export async function down(knex: Knex): Promise<void> {
  await dropForeignKeys(knex);
}
