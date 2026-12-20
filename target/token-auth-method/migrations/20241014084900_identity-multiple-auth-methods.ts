import type { Knex } from "knex";

import { defaultSleep } from "../../../src/rehearsal/db.ts";
import { TableName } from "../../tables.ts";
import { ATTEMPTS, changeTable, inTransaction, RETRY_PAUSE_MS, setLockTimeout } from "../table-change.ts";

// Changed after the review of round 1:
// - The backfill reads only tokens whose auth method is still null, in the order of their ids, so a run after an
//   interruption goes on with the tokens that are left.
// - No comment claims any more that two changeTable calls are one transaction: each call commits on its own.
// - No token is deleted, and the column stays nullable. NOT NULL has to wait until every login brings an auth method; it is
//   in ../contract/, for a person to run in low traffic.

const BATCH_SIZE = 1_000;
const BATCH_PAUSE_MS = 5;
const BATCH_LOCK_TIMEOUT_MS = 1_000;

const FILL_ON_INSERT = "identity_access_tokens_fill_auth_method";
const CASCADE_ON_UPDATE = "identities_cascade_auth_method";

// The column and its trigger arrive together, so no login of the running release falls between them.
const addColumn = (knex: Knex): Promise<void> =>
  changeTable(knex, TableName.IdentityAccessToken, async (trx) => {
    if (!(await trx.schema.hasColumn(TableName.IdentityAccessToken, "authMethod"))) {
      await trx.schema.alterTable(TableName.IdentityAccessToken, (t) => {
        t.string("authMethod").nullable();
      });
    }
    // FOR SHARE: without it, a login and a change of its identity could each miss what the other wrote.
    await trx.schema.raw(`
      CREATE OR REPLACE FUNCTION ${FILL_ON_INSERT}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        SELECT "authMethod" INTO NEW."authMethod"
        FROM "${TableName.Identity}" WHERE "id" = NEW."identityId" FOR SHARE;
        RETURN NEW;
      END $$`);
    await trx.schema.raw(`
      CREATE OR REPLACE TRIGGER ${FILL_ON_INSERT} BEFORE INSERT ON "${TableName.IdentityAccessToken}"
      FOR EACH ROW WHEN (NEW."authMethod" IS NULL) EXECUTE FUNCTION ${FILL_ON_INSERT}()`);
  });

const followIdentities = (knex: Knex): Promise<void> =>
  changeTable(knex, TableName.Identity, async (trx) => {
    await trx.schema.raw(`
      CREATE OR REPLACE FUNCTION ${CASCADE_ON_UPDATE}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE "${TableName.IdentityAccessToken}" SET "authMethod" = NEW."authMethod"
        WHERE "identityId" = NEW."id" AND "authMethod" IS DISTINCT FROM NEW."authMethod";
        RETURN NULL;
      END $$`);
    // Passing on a null would make the app's own update fail once the contract step has made the tokens' column NOT NULL.
    await trx.schema.raw(`
      CREATE OR REPLACE TRIGGER ${CASCADE_ON_UPDATE} AFTER UPDATE OF "authMethod" ON "${TableName.Identity}"
      FOR EACH ROW WHEN (NEW."authMethod" IS NOT NULL AND NEW."authMethod" IS DISTINCT FROM OLD."authMethod")
      EXECUTE FUNCTION ${CASCADE_ON_UPDATE}()`);
  });

interface Batch {
  filled: number;
  /** The highest id in the batch; null when there was nothing left to fill. */
  last: string | null;
}

const FILL_BATCH_SQL = `
  WITH page AS MATERIALIZED (
    SELECT token."id", identity."authMethod"
    FROM "${TableName.IdentityAccessToken}" AS token
    JOIN "${TableName.Identity}" AS identity ON identity."id" = token."identityId"
    WHERE token."id" > ? AND token."authMethod" IS NULL AND identity."authMethod" IS NOT NULL
    ORDER BY token."id" LIMIT ${BATCH_SIZE}
    FOR UPDATE OF token SKIP LOCKED
  ), filled AS (
    UPDATE "${TableName.IdentityAccessToken}" AS token SET "authMethod" = page."authMethod"
    FROM page WHERE token."id" = page."id"
    RETURNING token."id"
  )
  SELECT count(*)::int AS filled, max("id") AS last FROM filled`;

const fillBatch = (knex: Knex, after: string): Promise<Batch> =>
  inTransaction(knex, async (trx) => {
    await setLockTimeout(trx, BATCH_LOCK_TIMEOUT_MS);
    // The new column has no statistics yet. Without this, Postgres may read and sort the whole table for every batch.
    await trx.raw("SET LOCAL enable_sort = off");
    const { rows } = await trx.raw<{ rows: [Batch] }>(FILL_BATCH_SQL, [after]);
    return rows[0];
  });

interface Unfilled {
  /** Tokens whose identity has an auth method to copy. */
  fillable: number;
  total: number;
}

async function countUnfilled(knex: Knex): Promise<Unfilled> {
  const { rows } = await knex.raw<{ rows: [Unfilled] }>(`
    SELECT count(identity."authMethod")::int AS fillable, count(*)::int AS total
    FROM "${TableName.IdentityAccessToken}" AS token
    JOIN "${TableName.Identity}" AS identity ON identity."id" = token."identityId"
    WHERE token."authMethod" IS NULL`);
  return rows[0];
}

// `runBackfill` needs an integer key, and these ids are text. A batch starts after the last one, so that it does not read
// again what this run has filled. It skips the tokens the app has locked, and the next pass fills those.
async function backfill(knex: Knex): Promise<number> {
  let batches = 0;
  let total = 0;
  for (let pass = 1; pass <= ATTEMPTS; pass++) {
    for (let batch = await fillBatch(knex, ""); batch.last !== null; batch = await fillBatch(knex, batch.last)) {
      batches += 1;
      total += batch.filled;
      console.log(`Batch ${batches}: updated ${batch.filled} access tokens <> Total updated: ${total}`);
      await defaultSleep(BATCH_PAUSE_MS);
    }
    const left = await countUnfilled(knex);
    if (left.fillable === 0) return left.total;
    await defaultSleep(RETRY_PAUSE_MS);
  }
  throw new Error("some access tokens stayed locked, so they have no auth method yet; run the migration again");
}

// Every step can be repeated, so a run that was interrupted is finished by running it again.
export async function up(knex: Knex): Promise<void> {
  await addColumn(knex);
  await followIdentities(knex);
  const left = await backfill(knex);
  console.log(`${left} access tokens have no auth method, because their identity has none`);

  // ! We aren't dropping the authMethod column from the Identity itself, because we want to be able to easily roll back for the time being.
}

export async function down(knex: Knex): Promise<void> {
  await changeTable(knex, TableName.Identity, async (trx) => {
    await trx.schema.raw(`DROP TRIGGER IF EXISTS ${CASCADE_ON_UPDATE} ON "${TableName.Identity}"`);
    await trx.schema.raw(`DROP FUNCTION IF EXISTS ${CASCADE_ON_UPDATE}()`);
  });
  await changeTable(knex, TableName.IdentityAccessToken, async (trx) => {
    await trx.schema.raw(`DROP TRIGGER IF EXISTS ${FILL_ON_INSERT} ON "${TableName.IdentityAccessToken}"`);
    await trx.schema.raw(`DROP FUNCTION IF EXISTS ${FILL_ON_INSERT}()`);
    if (await trx.schema.hasColumn(TableName.IdentityAccessToken, "authMethod")) {
      await trx.schema.alterTable(TableName.IdentityAccessToken, (t) => {
        t.dropColumn("authMethod");
      });
    }
  });
}

const config = { transaction: false };
export { config };
