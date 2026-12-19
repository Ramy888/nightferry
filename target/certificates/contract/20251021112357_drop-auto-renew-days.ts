import type { Knex } from "knex";

import { withShortLock } from "../online.ts";

export const config = { transaction: false };

// Nothing runs this. A person signs it and runs it once no running release reads or writes "autoRenewDays".
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn("pki_api_enrollment_configs", "autoRenewDays"))) return;

  const differing = await knex("pki_api_enrollment_configs")
    .whereRaw(`"autoRenewDays" IS DISTINCT FROM "renewBeforeDays"`)
    .first("id");
  if (differing) throw new Error("autoRenewDays and renewBeforeDays differ, so autoRenewDays is still needed");

  await withShortLock(knex, [
    `DROP TRIGGER IF EXISTS trg_sync_config_auto_renew_days ON "pki_api_enrollment_configs"`,
    `DROP FUNCTION IF EXISTS trg_sync_config_auto_renew_days()`,
    `ALTER TABLE "pki_api_enrollment_configs" DROP COLUMN "autoRenewDays"`
  ]);
}

export async function down(): Promise<void> {
  throw new Error("this step is final: the setting is in renewBeforeDays, from which a new migration can copy it back");
}
