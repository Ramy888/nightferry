import type { Knex } from "knex";
import { TableName } from "../../tables.ts";
import { alterCertificates, runLocked } from "../online.ts";

export const config = { transaction: false };

const ALTER = `ALTER TABLE "${TableName.Certificate}"`;
const CHECK = "certificates_order_id_filled";

export async function up(knex: Knex): Promise<void> {
  await alterCertificates(knex, [
    `${ALTER} DROP CONSTRAINT IF EXISTS ${CHECK}`,
    `${ALTER} ADD CONSTRAINT ${CHECK} CHECK ("orderId" IS NOT NULL) NOT VALID`,
  ]);
  // Reads the whole table while writes go on, and fails when a certificate has no order.
  await runLocked(knex, [`${ALTER} VALIDATE CONSTRAINT ${CHECK}`]);
  // Postgres takes the valid check for proof and does not read the table again, so the check must go last.
  await alterCertificates(knex, [`${ALTER} ALTER COLUMN "orderId" SET NOT NULL`, `${ALTER} DROP CONSTRAINT ${CHECK}`]);
}

export async function down(knex: Knex): Promise<void> {
  await alterCertificates(knex, [
    `${ALTER} DROP CONSTRAINT IF EXISTS ${CHECK}`,
    `${ALTER} ALTER COLUMN "orderId" DROP NOT NULL`,
  ]);
}
