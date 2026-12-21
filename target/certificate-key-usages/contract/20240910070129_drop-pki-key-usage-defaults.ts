import type { Knex } from "knex";

import { createDefaults, dropDefaults, fillUsages, USAGE_TABLES } from "../online.ts";

// A person signs and runs it, once no running release writes a template or a certificate without its usages: from then
// on such a row keeps NULL usages, as it does with upstream's migration.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  await dropDefaults(knex);
}

// Brings the triggers back first, so that no row written during the fill is missed.
export async function down(knex: Knex): Promise<void> {
  await createDefaults(knex);
  for (const usages of USAGE_TABLES) await fillUsages(knex, usages);
}
