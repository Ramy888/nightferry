import type { Knex } from "knex";

import { changeTable } from "../online-ddl.ts";
import { TableName } from "../src/schema.ts";

export const config = { transaction: false };

// Destroys every idempotency key. A person signs and runs this, once no running pod writes `idempotencyKey` or names its
// index in ON CONFLICT. The index `event_outbox_idempotency_idx` goes with the column.
export async function up(knex: Knex): Promise<void> {
  await changeTable(knex, TableName.EventOutbox, [
    `DROP TRIGGER IF EXISTS "event_outbox_keep_event_id_in_step_insert" ON "event_outbox"`,
    `DROP TRIGGER IF EXISTS "event_outbox_keep_event_id_in_step_update" ON "event_outbox"`,
    `DROP FUNCTION IF EXISTS "event_outbox_keep_event_id_in_step"()`,
    `ALTER TABLE "event_outbox" DROP COLUMN IF EXISTS "idempotencyKey"`,
  ]);
}

export async function down(): Promise<void> {
  throw new Error("the dropped idempotency keys cannot be brought back; restore them from a backup");
}
