import type { Knex } from "knex";

import { defaultSleep } from "../../../src/rehearsal/db.ts";
import { TableName } from "../../tables.ts";
import { ATTEMPTS, changeTable, inTransaction, RETRY_PAUSE_MS, setLockTimeout } from "../table-change.ts";

const BATCH_SIZE = 1_000;
const BATCH_PAUSE_MS = 5;
const BATCH_LOCK_TIMEOUT_MS = 1_000;

const TOKENS = `"${TableName.IdentityAccessToken}"`;
const IDENTITIES = `"${TableName.Identity}"`;
const FILL_ON_INSERT = "identity_access_tokens_fill_auth_method";
const CASCADE_ON_UPDATE = "identities_cascade_auth_method";
const FILLED_CHECK = "identity_access_tokens_auth_method_filled";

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
        FROM ${IDENTITIES} WHERE "id" = NEW."identityId" FOR SHARE;
        RETURN NEW;
      END $$`);
    await trx.schema.raw(`
      CREATE OR REPLACE TRIGGER ${FILL_ON_INSERT} BEFORE INSERT ON ${TOKENS}
      FOR EACH ROW WHEN (NEW."authMethod" IS NULL) EXECUTE FUNCTION ${FILL_ON_INSERT}()`);
  });

const followIdentities = (knex: Knex): Promise<void> =>
  changeTable(knex, TableName.Identity, async (trx) => {
    await trx.schema.raw(`
      CREATE OR REPLACE FUNCTION ${CASCADE_ON_UPDATE}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE ${TOKENS} SET "authMethod" = NEW."authMethod"
        WHERE "identityId" = NEW."id" AND "authMethod" IS DISTINCT FROM NEW."authMethod";
        RETURN NULL;
      END $$`);
    // Passing on a null would make the app's own update fail, as the tokens' column ends NOT NULL.
    await trx.schema.raw(`
      CREATE OR REPLACE TRIGGER ${CASCADE_ON_UPDATE} AFTER UPDATE OF "authMethod" ON ${IDENTITIES}
      FOR EACH ROW WHEN (NEW."authMethod" IS NOT NULL AND NEW."authMethod" IS DISTINCT FROM OLD."authMethod")
      EXECUTE FUNCTION ${CASCADE_ON_UPDATE}()`);
  });

interface Batch {
  changed: number;
  /** The highest id in the batch; null when there was nothing left to change. */
  last: string | null;
}

interface Sweep {
  verb: "updated" | "deleted";
  sql: string;
}

/** Changes one page of the tokens without an auth method. `owner` says which identities they belong to. */
const batchSql = (owner: string, change: string): string => `
  WITH page AS MATERIALIZED (
    SELECT token."id", identity."authMethod"
    FROM ${TOKENS} AS token
    JOIN ${IDENTITIES} AS identity ON identity."id" = token."identityId"
    WHERE token."id" > ? AND token."authMethod" IS NULL AND ${owner}
    ORDER BY token."id" LIMIT ${BATCH_SIZE}
    FOR UPDATE OF token SKIP LOCKED
  ), changed AS (
    ${change} WHERE token."id" = page."id" RETURNING token."id"
  )
  SELECT count(*)::int AS changed, max("id") AS last FROM changed`;

const FILL: Sweep = {
  verb: "updated",
  sql: batchSql(
    `identity."authMethod" IS NOT NULL`,
    `UPDATE ${TOKENS} AS token SET "authMethod" = page."authMethod" FROM page`,
  ),
};

// ! As upstream does: the access tokens of an identity without an auth method are deleted.
const DELETE_UNCONFIGURED: Sweep = {
  verb: "deleted",
  sql: batchSql(`identity."authMethod" IS NULL`, `DELETE FROM ${TOKENS} AS token USING page`),
};

const runBatch = (knex: Knex, sql: string, after: string): Promise<Batch> =>
  inTransaction(knex, async (trx) => {
    await setLockTimeout(trx, BATCH_LOCK_TIMEOUT_MS);
    // The new column has no statistics yet. Without this, Postgres may read and sort the whole table for every batch.
    await trx.raw("SET LOCAL enable_sort = off");
    const { rows } = await trx.raw<{ rows: [Batch] }>(sql, [after]);
    return rows[0];
  });

// `runBackfill` needs an integer key, and these ids are text. A batch starts after the last one, so that it does not read
// again what this run has changed.
async function sweep(knex: Knex, { verb, sql }: Sweep): Promise<void> {
  let batches = 0;
  let total = 0;
  for (let batch = await runBatch(knex, sql, ""); batch.last !== null; batch = await runBatch(knex, sql, batch.last)) {
    batches += 1;
    total += batch.changed;
    console.log(`Batch ${batches}: ${verb} ${batch.changed} access tokens <> Total ${verb}: ${total}`);
    await defaultSleep(BATCH_PAUSE_MS);
  }
}

interface Unfilled {
  /** Tokens whose identity has an auth method to copy. */
  fillable: number;
  total: number;
}

async function countUnfilled(knex: Knex): Promise<Unfilled> {
  const { rows } = await knex.raw<{ rows: [Unfilled] }>(`
    SELECT count(identity."authMethod")::int AS fillable, count(*)::int AS total
    FROM ${TOKENS} AS token
    JOIN ${IDENTITIES} AS identity ON identity."id" = token."identityId"
    WHERE token."authMethod" IS NULL`);
  return rows[0];
}

/** Fills or deletes the tokens without an auth method. A batch skips those the app has locked; the next pass takes them. */
async function clearUnfilled(knex: Knex, until: keyof Unfilled): Promise<void> {
  for (let pass = 1; pass <= ATTEMPTS; pass++) {
    await sweep(knex, FILL);
    await sweep(knex, DELETE_UNCONFIGURED);
    const left = await countUnfilled(knex);
    if (left[until] === 0) return;
    await defaultSleep(RETRY_PAUSE_MS);
  }
  throw new Error("some access tokens stayed locked, so they have no auth method yet; run the migration again");
}

const refuseNewNulls = (knex: Knex): Promise<void> =>
  changeTable(knex, TableName.IdentityAccessToken, async (trx) => {
    await trx.schema.raw(`ALTER TABLE ${TOKENS} DROP CONSTRAINT IF EXISTS ${FILLED_CHECK}`);
    await trx.schema.raw(`ALTER TABLE ${TOKENS} ADD CONSTRAINT ${FILLED_CHECK} CHECK ("authMethod" IS NOT NULL) NOT VALID`);
  });

// Postgres skips the scan of SET NOT NULL, which would block every write, when a validated check already proves it.
async function setNotNull(knex: Knex): Promise<void> {
  await changeTable(knex, TableName.IdentityAccessToken, async (trx) => {
    await trx.schema.raw(`ALTER TABLE ${TOKENS} VALIDATE CONSTRAINT ${FILLED_CHECK}`);
  });
  await changeTable(knex, TableName.IdentityAccessToken, async (trx) => {
    await trx.schema.alterTable(TableName.IdentityAccessToken, (t) => {
      t.dropNullable("authMethod");
    });
    await trx.schema.raw(`ALTER TABLE ${TOKENS} DROP CONSTRAINT ${FILLED_CHECK}`);
  });
}

// Every step can be repeated, so a run that was interrupted is finished by running it again.
export async function up(knex: Knex): Promise<void> {
  await addColumn(knex);
  await followIdentities(knex);
  // The check also refuses an update of a token that is not filled yet, so the tokens to keep are filled before it is there.
  await clearUnfilled(knex, "fillable");
  await refuseNewNulls(knex);
  // Until the check was there, an identity without an auth method could still log in.
  await clearUnfilled(knex, "total");
  await setNotNull(knex);

  // ! We aren't dropping the authMethod column from the Identity itself, because we want to be able to easily roll back for the time being.
}

export async function down(knex: Knex): Promise<void> {
  await changeTable(knex, TableName.Identity, async (trx) => {
    await trx.schema.raw(`DROP TRIGGER IF EXISTS ${CASCADE_ON_UPDATE} ON ${IDENTITIES}`);
    await trx.schema.raw(`DROP FUNCTION IF EXISTS ${CASCADE_ON_UPDATE}()`);
  });
  await changeTable(knex, TableName.IdentityAccessToken, async (trx) => {
    await trx.schema.raw(`DROP TRIGGER IF EXISTS ${FILL_ON_INSERT} ON ${TOKENS}`);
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
