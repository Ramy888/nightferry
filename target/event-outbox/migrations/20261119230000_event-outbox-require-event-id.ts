import type { Knex } from "knex";

import { runBackfill } from "../../../src/backfill/backfill.ts";
import { changeTable, connectionUrl } from "../online-ddl.ts";
import { TableName } from "../src/schema.ts";

const TABLE = TableName.EventOutbox;
const KEEP_IN_STEP = `${TABLE}_keep_event_id_in_step`;
const EVENT_ID_CHECK = `${TABLE}_event_id_not_null`;
const BACKFILL_ID = `${TABLE}-require-event-id`;

// Each step commits on its own, so that no lock outlives it. Every step can be repeated after an interruption.
export const config = { transaction: false };

// An `idempotencyKey` is any text, so the two columns can only be equal when it is a UUID. Any other key stays as it
// is, because the pods that wrote it look for it in ON CONFLICT. A value another row of the consumer already has is not
// copied: the app's ON CONFLICT names one of the two indexes, and a conflict on the other would fail its write.
// OLD is null in an insert. The default has filled `eventId` by then, so there a UUID key wins over it.
const KEEP_IN_STEP_FUNCTION = `
  CREATE OR REPLACE FUNCTION "${KEEP_IN_STEP}"() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE
    key_id uuid;
  BEGIN
    IF NEW."idempotencyKey" ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
      key_id := NEW."idempotencyKey"::uuid;
    END IF;

    IF NEW."eventId" IS DISTINCT FROM OLD."eventId"
      AND NEW."idempotencyKey" = OLD."idempotencyKey"
      AND OLD."idempotencyKey" = OLD."eventId"::text
    THEN
      NEW."idempotencyKey" := NULL;
    ELSIF key_id IS DISTINCT FROM NEW."eventId"
      AND key_id IS NOT NULL
      AND (
        OLD."eventId" IS NULL
        OR (NEW."eventId" = OLD."eventId" AND NEW."idempotencyKey" IS DISTINCT FROM OLD."idempotencyKey")
      )
      AND NOT EXISTS (
        SELECT 1 FROM "${TABLE}" o
        WHERE o."consumer" = NEW."consumer" AND o."eventId" = key_id AND o."id" <> NEW."id"
      )
    THEN
      NEW."eventId" := key_id;
    END IF;

    NEW."eventId" := COALESCE(NEW."eventId", gen_random_uuid());

    IF NEW."idempotencyKey" IS NULL AND NOT EXISTS (
      SELECT 1 FROM "${TABLE}" o
      WHERE o."consumer" = NEW."consumer" AND o."idempotencyKey" = NEW."eventId"::text AND o."id" <> NEW."id"
    ) THEN
      NEW."idempotencyKey" := NEW."eventId"::text;
    END IF;
    RETURN NEW;
  END
  $$`;

async function isRequired(knex: Knex): Promise<boolean> {
  const { rows } = await knex.raw<{ rows: { required: boolean }[] }>(
    `SELECT attnotnull AS required FROM pg_attribute WHERE attrelid = ?::regclass AND attname = 'eventId'`,
    [TABLE],
  );
  return rows[0]?.required ?? false;
}

export async function up(knex: Knex): Promise<void> {
  // First, so that the backfill leaves no row behind: every row written from here on has both values.
  await changeTable(knex, TABLE, [
    KEEP_IN_STEP_FUNCTION,
    `ALTER TABLE "${TABLE}" ALTER COLUMN "eventId" SET DEFAULT gen_random_uuid()`,
    `CREATE OR REPLACE TRIGGER "${KEEP_IN_STEP}_insert" BEFORE INSERT ON "${TABLE}"
     FOR EACH ROW EXECUTE FUNCTION "${KEEP_IN_STEP}"()`,
    // The condition spares claims and settles the call once a row has both values.
    `CREATE OR REPLACE TRIGGER "${KEEP_IN_STEP}_update" BEFORE UPDATE ON "${TABLE}"
     FOR EACH ROW WHEN (
       NEW."eventId" IS NULL OR NEW."idempotencyKey" IS NULL
       OR NEW."eventId" IS DISTINCT FROM OLD."eventId"
       OR NEW."idempotencyKey" IS DISTINCT FROM OLD."idempotencyKey"
     ) EXECUTE FUNCTION "${KEEP_IN_STEP}"()`,
  ]);

  await runBackfill({
    url: connectionUrl(knex),
    plan: {
      id: BACKFILL_ID,
      table: TABLE,
      key: "id",
      // Changes nothing itself: the update trigger fills in what is missing, by the same rules as for the app's writes.
      set: `"eventId" = "eventId"`,
      where: `"eventId" IS NULL OR "idempotencyKey" IS NULL`,
      batchSize: 500,
    },
  });

  if (await isRequired(knex)) return;
  // With a validated check, SET NOT NULL need not scan the table under its ACCESS EXCLUSIVE lock.
  await changeTable(knex, TABLE, [
    `ALTER TABLE "${TABLE}" DROP CONSTRAINT IF EXISTS "${EVENT_ID_CHECK}",
     ADD CONSTRAINT "${EVENT_ID_CHECK}" CHECK ("eventId" IS NOT NULL) NOT VALID`,
  ]);
  await changeTable(knex, TABLE, [`ALTER TABLE "${TABLE}" VALIDATE CONSTRAINT "${EVENT_ID_CHECK}"`]);
  await changeTable(knex, TABLE, [
    `ALTER TABLE "${TABLE}" ALTER COLUMN "eventId" SET NOT NULL`,
    `ALTER TABLE "${TABLE}" DROP CONSTRAINT "${EVENT_ID_CHECK}"`,
  ]);
}

// Keeps both columns, their values and both indexes: the migrations before this one made them.
export async function down(knex: Knex): Promise<void> {
  // Without the triggers rows can lack an id again, so the next `up` must not take the backfill for finished.
  if (await knex.schema.hasTable("nightferry_backfill")) {
    await knex("nightferry_backfill").where({ id: BACKFILL_ID }).delete();
  }
  await changeTable(knex, TABLE, [
    `ALTER TABLE "${TABLE}" DROP CONSTRAINT IF EXISTS "${EVENT_ID_CHECK}",
     ALTER COLUMN "eventId" DROP NOT NULL, ALTER COLUMN "eventId" DROP DEFAULT`,
    `DROP TRIGGER IF EXISTS "${KEEP_IN_STEP}_insert" ON "${TABLE}"`,
    `DROP TRIGGER IF EXISTS "${KEEP_IN_STEP}_update" ON "${TABLE}"`,
    `DROP FUNCTION IF EXISTS "${KEEP_IN_STEP}"()`,
  ]);
}
