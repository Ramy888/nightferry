import type { Knex } from "knex";
import { alterCertificates, DROP_KEEP_IN_STEP, DROP_QUEUES, KEEP_IN_STEP, runLocked } from "../online.ts";

export const config = { transaction: false };

// For when the release that does not know about orders is gone: what only the migration and that release needed.
// Drops the trigger certs_orderid_keep_in_step and the tables certificate_order_backfill_1 and _2, with their functions.
export async function up(knex: Knex): Promise<void> {
  await alterCertificates(knex, DROP_KEEP_IN_STEP);
  await runLocked(knex, DROP_QUEUES);
}

/** The queues were used up, so only the trigger comes back. */
export async function down(knex: Knex): Promise<void> {
  await alterCertificates(knex, KEEP_IN_STEP);
}
