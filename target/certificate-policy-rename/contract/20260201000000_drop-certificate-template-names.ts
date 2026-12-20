import type { Knex } from "knex";
import { addNames, dropNames, restoreOldNames } from "../names.ts";
import { NEW, OLD } from "../sync.ts";

export const config = { transaction: false };

// Nothing runs this. A person signs it and runs it once no server of the release that writes to the old names is left.
export async function up(knex: Knex): Promise<void> {
  await restoreOldNames(knex);
  await dropNames(knex, OLD, NEW);
}

/** Builds the old names again from the new ones, which stay, and keeps both in step as before `up`. */
export async function down(knex: Knex): Promise<void> {
  await addNames(knex, OLD, NEW);
}
