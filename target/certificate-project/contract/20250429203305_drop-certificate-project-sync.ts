import type { Knex } from "knex";

import { briefly } from "../../certificates/online.ts";
import { copyProjects, dropProjectSync, syncProject } from "../online.ts";

// A person signs and runs it, once no running release issues a certificate without its project: from then on an insert
// without one fails.
export const config = { transaction: false };

// SHARE ROW EXCLUSIVE on certificates, for a change to the catalog only.
export async function up(knex: Knex): Promise<void> {
  await briefly(knex, dropProjectSync);
}

// Brings the trigger back first, so that no certificate written during the copy is missed.
export async function down(knex: Knex): Promise<void> {
  await briefly(knex, syncProject);
  await copyProjects(knex);
}
