import type { Knex } from "knex";

import { collapse, expand, NEW, OLD } from "../online.ts";

// A person signs and runs it, once no running release writes `pki_certificate_templates_v2` or `certificateTemplateId`:
// from then on those writes fail.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  await collapse(knex, OLD);
}

// Builds the old table and column again from the new ones, and keeps them equal as the migration does.
export async function down(knex: Knex): Promise<void> {
  await expand(knex, NEW, OLD);
}
