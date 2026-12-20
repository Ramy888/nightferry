import type { Knex } from "knex";
import { TableName } from "../../tables.ts";
import { alterCertificates, DROP_KEEP_IN_STEP, KEEP_IN_STEP } from "../online.ts";

// Each attempt to get the lock is a transaction of its own.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  await alterCertificates(knex, [
    // gen_random_uuid() is volatile: given along with the new column, it would rewrite the whole table under the lock.
    `ALTER TABLE "${TableName.Certificate}" ADD COLUMN IF NOT EXISTS "orderId" uuid`,
    `ALTER TABLE "${TableName.Certificate}" ALTER COLUMN "orderId" SET DEFAULT gen_random_uuid()`,
    ...KEEP_IN_STEP,
  ]);
}

export async function down(knex: Knex): Promise<void> {
  await alterCertificates(knex, [
    ...DROP_KEEP_IN_STEP,
    `ALTER TABLE "${TableName.Certificate}" DROP COLUMN IF EXISTS "orderId"`,
  ]);
}
