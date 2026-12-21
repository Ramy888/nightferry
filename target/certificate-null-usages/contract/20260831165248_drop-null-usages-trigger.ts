import type { Knex } from "knex";

import { dropStripOnWrite, stripOnWrite } from "../online.ts";

// A person signs and runs it, once no running release can store an empty element among the usages: from then on the
// table is as upstream's migration leaves it, without the trigger.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  await dropStripOnWrite(knex);
}

// Brings the trigger back only. No release that can still run writes an empty element, so rewriting every certificate
// would take row locks for nothing; the migration's up cleans any row that still has one.
export async function down(knex: Knex): Promise<void> {
  await stripOnWrite(knex);
}
