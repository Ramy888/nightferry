import type { Knex } from "knex";

import { TableName } from "../../tables.ts";
import { dropStripOnWrite, stripNullUsages, stripOnWrite } from "../online.ts";

// Every step commits on its own, so no row lock outlives its batch, and every step can run again after an interruption.
// The trigger waits at most 100 ms for its lock, lets the queued writes through and tries again.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.Certificate, "extendedKeyUsages"))) return;
  // Before the cleanup, so that no empty element written meanwhile is missed.
  await stripOnWrite(knex);
  await stripNullUsages(knex);
}

// The removed elements carried no value, so there is nothing to restore.
export async function down(knex: Knex): Promise<void> {
  await dropStripOnWrite(knex);
}
