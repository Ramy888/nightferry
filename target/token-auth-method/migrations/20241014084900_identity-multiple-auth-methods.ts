import type { Knex } from "knex";

import { defaultSleep, errorCode } from "../../../src/rehearsal/db.ts";
import { TableName } from "../../tables.ts";

const BATCH_SIZE = 1_000;
const BATCH_PAUSE_MS = 5;
const BATCH_LOCK_TIMEOUT_MS = 1_000;

// Writes queue behind a table lock that waits, so it gives up soon and tries again.
const TABLE_LOCK_TIMEOUT_MS = 100;
// Longer than Postgres's deadlock_timeout, after which a waiting session makes an autovacuum give way.
const MAINTENANCE_LOCK_TIMEOUT_MS = 10_000;

const ATTEMPTS = 60;
const RETRY_PAUSE_MS = 500;
const RETRYABLE = new Set(["55P03", "40P01"]);

const FILL_ON_INSERT = "identity_access_tokens_fill_auth_method";
const CASCADE_ON_UPDATE = "identities_cascade_auth_method";
const FILLED_CHECK = "identity_access_tokens_auth_method_filled";

const setLockTimeout = (trx: Knex.Transaction, ms: number) => trx.raw(`SET LOCAL lock_timeout = '${ms}ms'`);

/** Runs `work` in a short transaction of its own, again when it lost out on a lock. */
async function inTransaction<T>(knex: Knex, work: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await knex.transaction(work);
    } catch (error) {
      if (attempt >= ATTEMPTS || !RETRYABLE.has(errorCode(error) ?? "")) throw error;
      await defaultSleep(RETRY_PAUSE_MS);
    }
  }
}

/** Changes the definition of `table`. The first lock lets writes through and keeps autovacuum out of the way of the second. */
const changeTable = (knex: Knex, table: string, change: (trx: Knex.Transaction) => Promise<void>): Promise<void> =>
  inTransaction(knex, async (trx) => {
    await setLockTimeout(trx, MAINTENANCE_LOCK_TIMEOUT_MS);
    await trx.raw(`LOCK TABLE "${table}" IN SHARE UPDATE EXCLUSIVE MODE`);
    await setLockTimeout(trx, TABLE_LOCK_TIMEOUT_MS);
    await change(trx);
  });

const changeRows = (knex: Knex, change: (trx: Knex.Transaction) => Promise<number>): Promise<number> =>
  inTransaction(knex, async (trx) => {
    await setLockTimeout(trx, BATCH_LOCK_TIMEOUT_MS);
    return change(trx);
  });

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
    await trx.schema.raw(`DROP TRIGGER IF EXISTS ${FILL_ON_INSERT} ON "${TableName.IdentityAccessToken}"`);
    await trx.schema.raw(`
      CREATE TRIGGER ${FILL_ON_INSERT} BEFORE INSERT ON "${TableName.IdentityAccessToken}"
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
    await trx.schema.raw(`DROP TRIGGER IF EXISTS ${CASCADE_ON_UPDATE} ON "${TableName.Identity}"`);
    // Passing on a null would make the app's own update fail once the tokens' column is NOT NULL.
    await trx.schema.raw(`
      CREATE TRIGGER ${CASCADE_ON_UPDATE} AFTER UPDATE OF "authMethod" ON "${TableName.Identity}"
      FOR EACH ROW WHEN (NEW."authMethod" IS NOT NULL AND NEW."authMethod" IS DISTINCT FROM OLD."authMethod")
      EXECUTE FUNCTION ${CASCADE_ON_UPDATE}()`);
  });

// ! We delete the access tokens of identities that have no auth method set, as upstream does.
// A token with an auth method of its own stays: the next release wrote it.
const deleteBatch = (knex: Knex): Promise<number> =>
  changeRows(knex, (trx) =>
    trx(TableName.IdentityAccessToken)
      .whereNull("authMethod")
      .whereIn(
        "id",
        trx(TableName.IdentityAccessToken)
          .join(TableName.Identity, `${TableName.Identity}.id`, `${TableName.IdentityAccessToken}.identityId`)
          .whereNull(`${TableName.Identity}.authMethod`)
          .whereNull(`${TableName.IdentityAccessToken}.authMethod`)
          .limit(BATCH_SIZE)
          .select(`${TableName.IdentityAccessToken}.id`),
      )
      .delete(),
  );

async function deleteUnconfigured(knex: Knex): Promise<void> {
  let total = 0;
  for (let deleted = await deleteBatch(knex); deleted > 0; deleted = await deleteBatch(knex)) {
    total += deleted;
    console.log(`Deleted ${deleted} access tokens in batch <> Total deleted: ${total}`);
    await defaultSleep(BATCH_PAUSE_MS);
  }
}

const fillBatch = (knex: Knex, ids: string[]): Promise<number> =>
  changeRows(knex, (trx) =>
    trx(TableName.IdentityAccessToken)
      .whereIn("id", ids)
      .whereNull("authMethod")
      .whereIn("identityId", trx(TableName.Identity).whereNotNull("authMethod").select("id"))
      .update({
        authMethod: trx(TableName.Identity)
          .where(`${TableName.Identity}.id`, trx.ref(`${TableName.IdentityAccessToken}.identityId`))
          .select("authMethod"),
      }),
  );

// `runBackfill` needs an integer key, and these ids are text. The pages follow the primary key instead of asking for rows
// without an auth method, which would read the rows already filled again for every batch.
async function backfill(knex: Knex): Promise<void> {
  const pageAfter = (id: string): Promise<string[]> =>
    knex(TableName.IdentityAccessToken).where("id", ">", id).orderBy("id").limit(BATCH_SIZE).pluck("id");

  let total = 0;
  for (let ids = await pageAfter(""); ids.length > 0; ids = await pageAfter(ids.at(-1)!)) {
    const updated = await fillBatch(knex, ids);
    if (updated === 0) continue;
    total += updated;
    console.log(`Updated ${updated} access tokens in batch <> Total updated: ${total}`);
    await defaultSleep(BATCH_PAUSE_MS);
  }
}

async function assertFilled(knex: Knex): Promise<void> {
  const row = await knex(TableName.IdentityAccessToken).whereNull("authMethod").count({ left: "*" }).first();
  const left = Number(row?.left);
  if (left === 0) return;
  const message = `${left} access tokens still have no auth method, so the column stays nullable; run the migration again`;
  console.error(message);
  throw new Error(message);
}

// Postgres skips the scan of SET NOT NULL, which would block every write, when a validated check already proves it.
async function requireAuthMethod(knex: Knex): Promise<void> {
  const table = `"${TableName.IdentityAccessToken}"`;
  await changeTable(knex, TableName.IdentityAccessToken, async (trx) => {
    await trx.schema.raw(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${FILLED_CHECK}`);
    await trx.schema.raw(`ALTER TABLE ${table} ADD CONSTRAINT ${FILLED_CHECK} CHECK ("authMethod" IS NOT NULL) NOT VALID`);
  });
  await changeTable(knex, TableName.IdentityAccessToken, async (trx) => {
    await trx.schema.raw(`ALTER TABLE ${table} VALIDATE CONSTRAINT ${FILLED_CHECK}`);
  });
  await changeTable(knex, TableName.IdentityAccessToken, async (trx) => {
    await trx.schema.alterTable(TableName.IdentityAccessToken, (t) => {
      t.dropNullable("authMethod");
    });
    await trx.schema.raw(`ALTER TABLE ${table} DROP CONSTRAINT ${FILLED_CHECK}`);
  });
}

// Every step can be repeated, so a run that was interrupted is finished by running it again.
export async function up(knex: Knex): Promise<void> {
  await addColumn(knex);
  await followIdentities(knex);
  await deleteUnconfigured(knex);
  await backfill(knex);
  await assertFilled(knex);
  await requireAuthMethod(knex);

  // ! We aren't dropping the authMethod column from the Identity itself, because we want to be able to easily roll back for the time being.
}

export async function down(knex: Knex): Promise<void> {
  await changeTable(knex, TableName.Identity, async (trx) => {
    await trx.schema.raw(`DROP TRIGGER IF EXISTS ${CASCADE_ON_UPDATE} ON "${TableName.Identity}"`);
    await trx.schema.raw(`DROP FUNCTION IF EXISTS ${CASCADE_ON_UPDATE}()`);
  });
  // In one transaction: a login between the two would find the column required and nothing to fill it.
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
