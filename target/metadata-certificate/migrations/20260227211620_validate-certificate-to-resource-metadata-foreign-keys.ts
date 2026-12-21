import type { Knex } from "knex";

import { validateForeignKeys } from "../online.ts";

// Every key is validated in a transaction of its own.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  await validateForeignKeys(knex);
}

export async function down(): Promise<void> {
  // Postgres cannot make a key unvalidated again; the previous file's down drops the keys.
}
