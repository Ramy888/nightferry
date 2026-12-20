import type { Knex } from "knex";
import { addNames, dropNames, restoreOldNames } from "../names.ts";
import { NEW, OLD } from "../sync.ts";

// Every step commits on its own and can be repeated, so that a run that was interrupted can start again from the top.
export const config = { transaction: false };

/** Puts the policies beside the templates. Nothing is renamed or dropped: see `contract/` for that. */
export async function up(knex: Knex): Promise<void> {
  await addNames(knex, NEW, OLD);
}

/** Takes away only what `up` added, once the old names hold everything written to the new ones. */
export async function down(knex: Knex): Promise<void> {
  await restoreOldNames(knex);
  await dropNames(knex, NEW, OLD);
}
