import type { Knex } from "knex";

import { briefly, keepUpdatedAt, syncRenewalDays } from "../online.ts";
import { TableName } from "../src/schema.ts";

// Destructive, so a person signs and runs it, once no running release reads or writes "autoRenewDays" any more.
export const config = { transaction: false };

// ACCESS EXCLUSIVE on the small config table, for changes to the catalog only. The trigger names the column, so both go
// in one transaction: a write between the two would fail.
export async function up(knex: Knex): Promise<void> {
  await briefly(knex, async (trx) => {
    await trx.raw(`DROP TRIGGER IF EXISTS sync_pki_api_enrollment_config_renew_days ON "${TableName.PkiApiEnrollmentConfig}"`);
    await trx.raw("DROP FUNCTION IF EXISTS sync_pki_api_enrollment_config_renew_days()");
    await trx.raw(`ALTER TABLE "${TableName.PkiApiEnrollmentConfig}" DROP COLUMN IF EXISTS "autoRenewDays"`);
  });
}

// The column, its trigger and its days come back in one transaction, so no release ever reads "autoRenewDays" without
// its days. That is why the copy is not in batches: ACCESS EXCLUSIVE on the config table lasts until every row is copied.
export async function down(knex: Knex): Promise<void> {
  const table = TableName.PkiApiEnrollmentConfig;
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "autoRenewDays" integer`);
    await syncRenewalDays(trx);
    await keepUpdatedAt(trx);
    await trx.raw(
      `UPDATE "${table}" SET "autoRenewDays" = "renewBeforeDays" WHERE "autoRenewDays" IS DISTINCT FROM "renewBeforeDays"`
    );
  });
}
