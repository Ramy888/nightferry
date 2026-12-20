import type { Knex } from "knex";
import type { Client } from "pg";

import { runBackfill } from "../../../src/backfill/backfill.ts";
import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { briefly } from "../../certificates/online.ts";
import { connectionUrl, dropIdempotencyKeySync, syncIdempotencyKey } from "../online.ts";
import { TableName } from "../src/schema.ts";

// Every step commits on its own, so no lock outlives its step, and every step can run again after an interruption.
// Postgres also refuses to build or drop an index CONCURRENTLY inside a transaction.
export const config = { transaction: false };

const TABLE = TableName.EventOutbox;
const IDEMPOTENCY_INDEX = `${TABLE}_idempotency_idx`;
const EVENT_ID_CHECK = `${TABLE}_event_id_not_null`;
const BACKFILL_ID = "20261119230000_event-outbox-require-event-id";

// A build whose migration was killed can still be running in the database.
const WAIT_FOR_BUILD_MS = 10 * 60_000;

// Also finishes a check that an interrupted run left NOT VALID.
async function requireEventId(knex: Knex): Promise<void> {
  const { nullable } = await knex(TABLE).columnInfo("eventId");
  if (!nullable) return;
  // ACCESS EXCLUSIVE, for a change to the catalog only: NOT VALID reads no row.
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${TABLE}" DROP CONSTRAINT IF EXISTS "${EVENT_ID_CHECK}"`);
    await trx.raw(`ALTER TABLE "${TABLE}" ADD CONSTRAINT "${EVENT_ID_CHECK}" CHECK ("eventId" IS NOT NULL) NOT VALID`);
  });
  // SHARE UPDATE EXCLUSIVE lets writes go on while the rows are read.
  await knex.raw(`ALTER TABLE "${TABLE}" VALIDATE CONSTRAINT "${EVENT_ID_CHECK}"`);
  // ACCESS EXCLUSIVE again, but the valid check spares SET NOT NULL from reading the rows. In one statement Postgres
  // would drop the check first, and read them all.
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${TABLE}" ALTER COLUMN "eventId" SET NOT NULL`);
    await trx.raw(`ALTER TABLE "${TABLE}" DROP CONSTRAINT "${EVENT_ID_CHECK}"`);
  });
}

// Every release since `eventId` was added writes it and none reads `idempotencyKey`. The default covers a pod
// from before that release still inserting during a rolling deploy.
export async function up(knex: Knex): Promise<void> {
  const url = connectionUrl(knex);

  // ACCESS EXCLUSIVE, for a change to the catalog only. Before the backfill, so that no row written after the backfill
  // has read its last key can lack an id.
  await briefly(knex, (trx) =>
    trx.raw(`ALTER TABLE "${TABLE}" ALTER COLUMN "eventId" SET DEFAULT gen_random_uuid()`)
  );
  // Locks one batch of rows at a time, and lets go of them soon when it has to wait for a row the app holds.
  await runBackfill({
    url,
    plan: {
      id: BACKFILL_ID,
      table: TABLE,
      key: "id",
      set: `"eventId" = gen_random_uuid()`,
      where: `"eventId" IS NULL`,
      batchSize: 1000
    },
    pauseMs: 50,
    lockTimeoutMs: 100,
    retries: 10
  });
  await requireEventId(knex);

  // Lets writes go on. Before the trigger: ON CONFLICT names only the index on `eventId`, so with equal values under a
  // second unique index, two inserts of one event at the same time could fail instead of skipping it.
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${IDEMPOTENCY_INDEX}"`);
  // SHARE ROW EXCLUSIVE, for a change to the catalog only.
  await briefly(knex, syncIdempotencyKey);
}

async function buildIdempotencyIndex(knex: Knex): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    await ensureIndex({
      client,
      name: IDEMPOTENCY_INDEX,
      createSql: `CREATE UNIQUE INDEX CONCURRENTLY "${IDEMPOTENCY_INDEX}" ON "${TABLE}" ("consumer", "idempotencyKey")
        WHERE ("idempotencyKey" IS NOT NULL)`,
      waitMs: WAIT_FOR_BUILD_MS
    });
  } finally {
    await knex.client.releaseConnection(client);
  }
}

// Rows keep the ids and keys they were given.
export async function down(knex: Knex): Promise<void> {
  // ACCESS EXCLUSIVE, for a change to the catalog only, as is the last step.
  await briefly(knex, dropIdempotencyKeySync);
  await buildIdempotencyIndex(knex);
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${TABLE}" DROP CONSTRAINT IF EXISTS "${EVENT_ID_CHECK}"`);
    await trx.raw(`ALTER TABLE "${TABLE}" ALTER COLUMN "eventId" DROP NOT NULL, ALTER COLUMN "eventId" DROP DEFAULT`);
    // Rows can lack an id again from here on, so a later `up` has to look at all of them.
    if (await trx.schema.hasTable("nightferry_backfill")) {
      await trx("nightferry_backfill").where({ id: BACKFILL_ID }).delete();
    }
  });
}
