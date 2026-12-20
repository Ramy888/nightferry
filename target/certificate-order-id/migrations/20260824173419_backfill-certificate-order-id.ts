import type { Knex } from "knex";
import { runBackfill } from "../../../src/backfill/backfill.ts";
import { TableName } from "../../tables.ts";
import { DROP_QUEUES, QUEUES, runLocked, urlOf } from "../online.ts";

export const config = { transaction: false };

const PROGRESS = "nightferry_backfill";
const BATCH = 500;

// An order that changed since it was queued was written by the app, and stays.
const APPLY = `
  CREATE OR REPLACE FUNCTION apply_certificate_orders() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    UPDATE "${TableName.Certificate}" AS certificate
    SET "orderId" = filled."orderId"
    FROM filled
    WHERE certificate.id = filled."certificateId"
      AND certificate."orderId" IS NOT DISTINCT FROM filled."previousOrderId";
    RETURN NULL;
  END $$`;

/**
 * Decides the order of every certificate that has none or not the one of its chain. A cycle of renewals has no chain.
 * A batch takes one row from each of as many neighbouring pages as it has rows. The next one finds the room the old versions
 * left on those pages, and a row that stays on its page needs no new entry in any index, which is most of what is written.
 */
const fillQueue = (queue: string): string => `
  INSERT INTO "${queue}" ("certificateId", "previousOrderId", "orderId")
  WITH RECURSIVE ranked AS (
    SELECT id, "renewedFromCertificateId", "orderId", ctid::text::point AS place,
           ROW_NUMBER() OVER (PARTITION BY "renewedFromCertificateId" ORDER BY "createdAt", id) AS sibling_rank
    FROM "${TableName.Certificate}"
  ),
  chain AS (
    SELECT id, place, "orderId" AS previous, COALESCE("orderId", gen_random_uuid()) AS wanted
    FROM ranked
    WHERE "renewedFromCertificateId" IS NULL OR sibling_rank > 1
    UNION ALL
    SELECT ranked.id, ranked.place, ranked."orderId", chain.wanted
    FROM ranked
    JOIN chain ON ranked."renewedFromCertificateId" = chain.id
    WHERE ranked.sibling_rank = 1
  )
  SELECT id, previous, wanted
  FROM (
    SELECT id, place, previous, wanted FROM chain WHERE previous IS DISTINCT FROM wanted
    UNION ALL
    SELECT id, place, NULL, gen_random_uuid()
    FROM ranked
    WHERE "orderId" IS NULL AND NOT EXISTS (SELECT 1 FROM chain WHERE chain.id = ranked.id)
  ) AS decided
  ORDER BY floor(place[0] / ${BATCH}), place[1], place[0]`;

/** The certificates have no integer key to batch by, so the queue numbers them. It is there in full or not at all. */
async function createQueue(knex: Knex, queue: string): Promise<void> {
  if (await knex.schema.hasTable(queue)) return;
  await runLocked(knex, [
    APPLY,
    `CREATE TABLE "${queue}" (
       n bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       "certificateId" uuid NOT NULL,
       "previousOrderId" uuid,
       "orderId" uuid NOT NULL,
       applied boolean NOT NULL DEFAULT false
     )`,
    fillQueue(queue),
    `CREATE TRIGGER apply_certificate_orders AFTER UPDATE ON "${queue}"
     REFERENCING NEW TABLE AS filled FOR EACH STATEMENT EXECUTE FUNCTION apply_certificate_orders()`,
    `ANALYZE "${queue}"`,
  ]);
}

export async function up(knex: Knex): Promise<void> {
  const url = urlOf(knex.client.config.connection);
  // A renewal made during the first pass may have found no order to join yet; the second pass brings it in.
  for (const queue of QUEUES) {
    await createQueue(knex, queue);
    await runBackfill({
      url,
      plan: { id: queue, table: queue, key: "n", set: "applied = true", where: "NOT applied", batchSize: BATCH },
      pauseMs: 20,
      lockTimeoutMs: 100,
      retries: 10,
    });
  }
}

/** The orders stay until the column goes. Without the progress a later run starts afresh. */
export async function down(knex: Knex): Promise<void> {
  await runLocked(knex, DROP_QUEUES);
  if (await knex.schema.hasTable(PROGRESS)) await knex(PROGRESS).whereIn("id", QUEUES).delete();
}
