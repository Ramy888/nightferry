import type { Knex } from "knex";
import { withShortLocks } from "../online.ts";

export const config = { transaction: false };

// Nothing runs this. A person signs it and runs it once no server of the release that writes to the old names is left.
export async function up(knex: Knex): Promise<void> {
  await withShortLocks(knex, async (trx) => {
    await trx.raw(`DROP TRIGGER IF EXISTS "pki_certificate_profiles_updatedAt_then_policy" ON pki_certificate_profiles`);
    await trx.raw(`ALTER TABLE pki_certificate_profiles DROP COLUMN IF EXISTS "certificateTemplateId"`);
    await trx.raw(`DROP FUNCTION IF EXISTS certificate_profiles_policy, fill_certificate_profile, copy_certificate_policy`);
  });
  await withShortLocks(knex, async (trx) => {
    await trx.raw(`DROP TRIGGER IF EXISTS mirror ON pki_certificate_policies`);
    await trx.raw(`DROP TRIGGER IF EXISTS take_turns ON pki_certificate_policies`);
    await trx.raw(`DROP TABLE IF EXISTS pki_certificate_templates_v2`);
    await trx.raw(`DROP FUNCTION IF EXISTS certificate_templates_to_policies, certificate_policies_to_templates, certificate_policies_take_turns`);
    await trx.raw(`DROP TABLE IF EXISTS certificate_policies_to_copy, certificate_profiles_to_fill`);
  });
}

export async function down(): Promise<void> {
  throw new Error("the old names are gone for good: restore them from a backup");
}
