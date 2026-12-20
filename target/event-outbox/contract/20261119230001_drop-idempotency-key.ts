import type { Knex } from "knex";

import { briefly } from "../../certificates/online.ts";
import { dropIdempotencyKeySync, syncIdempotencyKey } from "../online.ts";
import { TableName } from "../src/schema.ts";

// Destructive, so a person signs and runs it, once no running release reads or writes "idempotencyKey" any more.
export const config = { transaction: false };

// ACCESS EXCLUSIVE, for changes to the catalog only. The trigger names the column, so both go in one transaction: a
// write between the two would fail.
export async function up(knex: Knex): Promise<void> {
  await briefly(knex, async (trx) => {
    await dropIdempotencyKeySync(trx);
    await trx.raw(`ALTER TABLE "${TableName.EventOutbox}" DROP COLUMN IF EXISTS "idempotencyKey"`);
  });
}

// The keys themselves are lost: rows have none until their "eventId" is written again.
export async function down(knex: Knex): Promise<void> {
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${TableName.EventOutbox}" ADD COLUMN IF NOT EXISTS "idempotencyKey" varchar(255)`);
    await syncIdempotencyKey(trx);
  });
}
