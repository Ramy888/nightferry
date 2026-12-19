import type { Knex } from "knex";

import { TableName } from "../src/schema.ts";

// For a person to sign and run, once no running release reads or writes "autoRenewDays" any more.
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`SET LOCAL lock_timeout = '100ms'`);
  await knex.raw(`DROP TRIGGER IF EXISTS "sync_renew_before_days" ON "${TableName.PkiApiEnrollmentConfig}"`);
  await knex.raw(`DROP FUNCTION IF EXISTS sync_renew_before_days()`);
  await knex.raw(`ALTER TABLE "${TableName.PkiApiEnrollmentConfig}" DROP COLUMN IF EXISTS "autoRenewDays"`);
}

export async function down(): Promise<void> {
  throw new Error("dropping autoRenewDays cannot be undone");
}
