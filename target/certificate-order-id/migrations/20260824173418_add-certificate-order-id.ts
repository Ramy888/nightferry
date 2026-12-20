import type { Knex } from "knex";

import { defaultSleep } from "../../../src/rehearsal/db.ts";
import { briefly } from "../../certificates/online.ts";
import { TableName } from "../../tables.ts";

// Every step commits on its own, so no lock outlives its step, and every step can run again after an interruption.
export const config = { transaction: false };

const TABLE = TableName.Certificate;
const ORDER_CHECK = `${TABLE}_order_id_not_null`;
const ORDER_SYNC = "join_renewed_certificate_order";

// A full page has no room for the new version of a row, which then moves and needs a new entry in every index. So a batch
// changes a few rows per page: Postgres clears their old versions after the commit, and the next rows fit in that space.
const BATCH_PAGES = 128;
const ROWS_PER_PAGE = 2;

// Upstream lets the first renewal of a certificate join its order; every later one starts an order of its own. So this
// is the certificate whose order `c` shares, or null when `c` is the head of a chain.
const JOINED = `
  CASE WHEN NOT EXISTS (
    SELECT 1 FROM "${TABLE}" AS sibling
    WHERE sibling."renewedFromCertificateId" = c."renewedFromCertificateId"
      AND (sibling."createdAt", sibling."id") < (c."createdAt", c."id")
  ) THEN c."renewedFromCertificateId" END`;

// The whole chain of every certificate among the given ids that has no order yet: up to its head, then down again.
const CHAINS = `
  WITH RECURSIVE climb AS (
    SELECT c."id", ${JOINED} AS original
    FROM "${TABLE}" AS c
    WHERE c."id" = ANY (?::uuid[]) AND c."orderId" IS NULL
    UNION
    SELECT c."id", ${JOINED}
    FROM climb JOIN "${TABLE}" AS c ON c."id" = climb.original
  ),
  chain AS (
    SELECT "id" AS head, "id" FROM climb WHERE original IS NULL
    UNION ALL
    SELECT chain.head, c."id"
    FROM chain JOIN "${TABLE}" AS c ON c."renewedFromCertificateId" = chain."id"
    WHERE ${JOINED} IS NOT NULL
  )`;

/**
 * Lets a renewal that a release links to its original join the order, as the running release does not know about orders.
 * The lock on the original makes this wait for a batch that is giving it an order, and the batch wait for this.
 */
async function syncOrders(trx: Knex.Transaction): Promise<void> {
  await trx.raw(`
    CREATE OR REPLACE FUNCTION ${ORDER_SYNC}() RETURNS trigger AS $$
    DECLARE
      original_order uuid;
    BEGIN
      IF TG_OP = 'UPDATE' THEN
        IF NEW."renewedFromCertificateId" = OLD."renewedFromCertificateId" THEN
          RETURN NEW;
        END IF;
      END IF;
      SELECT "orderId" INTO original_order FROM "${TABLE}"
      WHERE "id" = NEW."renewedFromCertificateId" FOR NO KEY UPDATE;
      IF NOT EXISTS (
        SELECT 1 FROM "${TABLE}"
        WHERE "renewedFromCertificateId" = NEW."renewedFromCertificateId" AND "id" <> NEW."id"
      ) THEN
        NEW."orderId" := COALESCE(original_order, NEW."orderId");
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await trx.raw(`
    CREATE OR REPLACE TRIGGER ${ORDER_SYNC}
    BEFORE INSERT OR UPDATE OF "renewedFromCertificateId" ON "${TABLE}"
    FOR EACH ROW WHEN (NEW."renewedFromCertificateId" IS NOT NULL)
    EXECUTE FUNCTION ${ORDER_SYNC}()
  `);
}

/** Gives a few certificates on each page from `page` on an order, with their whole chains, and returns how many it picked. */
async function orderBatch(trx: Knex.Transaction, page: number): Promise<number> {
  // The new column has no statistics, and a wrong guess would read the whole table for every batch.
  await trx.raw("SET LOCAL enable_seqscan = off");
  const { rows } = await trx.raw<{ rows: { id: string }[] }>(
    `SELECT "id" FROM (
       SELECT "id", ROW_NUMBER() OVER (PARTITION BY (ctid::text::point)[0] ORDER BY ctid) AS place
       FROM "${TABLE}" WHERE ctid >= ?::tid AND ctid < ?::tid AND "orderId" IS NULL
     ) AS unordered WHERE place <= ${ROWS_PER_PAGE}`,
    [`(${page},0)`, `(${page + BATCH_PAGES},0)`]
  );
  if (rows.length === 0) return 0;
  const ids = rows.map(({ id }) => id);
  await trx.raw(
    `${CHAINS}
     SELECT 1 FROM "${TABLE}" WHERE "id" = ANY (ARRAY(SELECT "id" FROM chain)) ORDER BY "id" FOR NO KEY UPDATE`,
    [ids]
  );
  // Reads the chains again: a renewal may have joined one before it was locked, with an order the chain then takes over.
  await trx.raw(
    `${CHAINS},
     orders AS (
       SELECT chain.head,
              COALESCE((array_agg(c."orderId") FILTER (WHERE c."orderId" IS NOT NULL))[1], gen_random_uuid()) AS "orderId"
       FROM chain JOIN "${TABLE}" AS c ON c."id" = chain."id"
       GROUP BY chain.head
     )
     UPDATE "${TABLE}" AS target SET "orderId" = orders."orderId"
     FROM chain JOIN orders ON orders.head = chain.head
     WHERE target."id" = chain."id" AND target."orderId" IS NULL`,
    [ids]
  );
  // Certificates renewed from each other in a circle have no head.
  await trx.raw(
    `UPDATE "${TABLE}" SET "orderId" = gen_random_uuid() WHERE "id" = ANY (?::uuid[]) AND "orderId" IS NULL`,
    [ids]
  );
  return ids.length;
}

/** Walks the table once in the order it is stored, and returns how many certificates it picked. */
async function orderPages(knex: Knex): Promise<number> {
  const { rows } = await knex.raw<{ rows: { pages: number }[] }>(
    `SELECT (pg_relation_size('"${TABLE}"') / current_setting('block_size')::int)::int AS pages`
  );
  const pages = rows[0]?.pages ?? 0;
  let ordered = 0;
  let page = 0;
  while (page < pages) {
    const from = page;
    const began = performance.now();
    const picked = await briefly(knex, (trx) => orderBatch(trx, from));
    ordered += picked;
    if (picked === 0) page += BATCH_PAGES;
    // Resting as long as the batch took slows the migration down when the disk falls behind.
    await defaultSleep(performance.now() - began);
  }
  return ordered;
}

// `runBackfill` cannot do this: it walks an integer key, and the table has only a uuid.
async function orderCertificates(knex: Knex): Promise<void> {
  // An update by the app may move a certificate to a page the walk does not reach, so it ends with a walk that finds none.
  let picked: number;
  do {
    picked = await orderPages(knex);
  } while (picked > 0);
}

async function requireOrder(knex: Knex): Promise<void> {
  // ACCESS EXCLUSIVE, for a change to the catalog only: NOT VALID reads no row.
  await briefly(knex, (trx) =>
    trx.raw(`
      ALTER TABLE "${TABLE}"
        DROP CONSTRAINT IF EXISTS "${ORDER_CHECK}",
        ADD CONSTRAINT "${ORDER_CHECK}" CHECK ("orderId" IS NOT NULL) NOT VALID
    `)
  );
  // SHARE UPDATE EXCLUSIVE lets writes go on while the rows are read.
  await knex.raw(`ALTER TABLE "${TABLE}" VALIDATE CONSTRAINT "${ORDER_CHECK}"`);
  // ACCESS EXCLUSIVE again, but the valid check spares SET NOT NULL from reading the rows. It has to be dropped in a
  // statement of its own: in one statement Postgres drops it first.
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${TABLE}" ALTER COLUMN "orderId" SET NOT NULL`);
    await trx.raw(`ALTER TABLE "${TABLE}" DROP CONSTRAINT "${ORDER_CHECK}"`);
  });
}

export async function up(knex: Knex): Promise<void> {
  // ACCESS EXCLUSIVE, for changes to the catalog only: a default that is set after the column is added rewrites no row.
  // All three commit together, so no certificate is written without an order from here on.
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${TABLE}" ADD COLUMN IF NOT EXISTS "orderId" uuid`);
    await trx.raw(`ALTER TABLE "${TABLE}" ALTER COLUMN "orderId" SET DEFAULT gen_random_uuid()`);
    await syncOrders(trx);
  });
  // Locks one batch of chains at a time.
  await orderCertificates(knex);
  await requireOrder(knex);
}

// Keeps the column and its orders, because dropping them would destroy data; `up` can run again on what is left.
export async function down(knex: Knex): Promise<void> {
  // ACCESS EXCLUSIVE, for changes to the catalog only.
  await briefly(knex, async (trx) => {
    await trx.raw(`DROP TRIGGER IF EXISTS ${ORDER_SYNC} ON "${TABLE}"`);
    await trx.raw(`DROP FUNCTION IF EXISTS ${ORDER_SYNC}()`);
    await trx.raw(`ALTER TABLE "${TABLE}" DROP CONSTRAINT IF EXISTS "${ORDER_CHECK}"`);
    if (await trx.schema.hasColumn(TABLE, "orderId")) {
      await trx.raw(`ALTER TABLE "${TABLE}" ALTER COLUMN "orderId" DROP NOT NULL, ALTER COLUMN "orderId" DROP DEFAULT`);
    }
  });
}
