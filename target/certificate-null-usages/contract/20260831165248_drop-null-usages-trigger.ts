import type { Knex } from "knex";

import { dropStripOnWrite, stripNullUsages, stripOnWrite } from "../online.ts";

// A person signs and runs it, once no running release can store an empty element among the usages: from then on the
// table is as upstream's migration leaves it, without the trigger.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  await dropStripOnWrite(knex);
}

// Brings the trigger back first, so that no empty element written during the cleanup is missed.
export async function down(knex: Knex): Promise<void> {
  await stripOnWrite(knex);
  await stripNullUsages(knex);
}
