import type { Knex } from "knex";

import { defaultSleep } from "../../../src/rehearsal/db.ts";
import { briefly } from "../../certificates/online.ts";
import { TableName } from "../../tables.ts";

// Every step commits on its own, so no lock outlives its step, and every step can run again after an interruption.
export const config = { transaction: false };

const TOKENS = TableName.IdentityAccessToken;
const IDENTITIES = TableName.Identity;
const SYNC = "sync_identity_access_token_auth_method";
const TOKEN_TRIGGER = `${SYNC}_on_token`;
const IDENTITY_TRIGGER = `${SYNC}_on_identity`;
const CHECK = `${TOKENS}_auth_method_not_null`;

const BATCH_SIZE = 1000;
const PAUSE_MS = 50;
const STATEMENT_TIMEOUT = "30s";

/**
 * The running release logs in without `authMethod`, so a new token takes its identity's. A change to an identity's auth
 * method reaches its tokens, which answer for it in both releases.
 */
async function syncAuthMethods(trx: Knex.Transaction): Promise<void> {
  await trx.raw(`
    CREATE OR REPLACE FUNCTION ${SYNC}() RETURNS trigger AS $$
    BEGIN
      IF TG_TABLE_NAME = '${TOKENS}' THEN
        IF NEW."authMethod" IS NULL THEN
          SELECT "authMethod" INTO NEW."authMethod" FROM "${IDENTITIES}" WHERE "id" = NEW."identityId";
        END IF;
      ELSE
        UPDATE "${TOKENS}" SET "authMethod" = NEW."authMethod"
        WHERE "identityId" = NEW."id" AND "authMethod" IS DISTINCT FROM NEW."authMethod";
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await trx.raw(`
    CREATE OR REPLACE TRIGGER ${TOKEN_TRIGGER}
    BEFORE INSERT ON "${TOKENS}"
    FOR EACH ROW EXECUTE FUNCTION ${SYNC}()
  `);
  await trx.raw(`
    CREATE OR REPLACE TRIGGER ${IDENTITY_TRIGGER}
    AFTER UPDATE OF "authMethod" ON "${IDENTITIES}"
    FOR EACH ROW WHEN (NEW."authMethod" IS DISTINCT FROM OLD."authMethod")
    EXECUTE FUNCTION ${SYNC}()
  `);
}

interface Batch {
  /** The greatest id the batch looked at, or null when no token is left after the previous batch. */
  last: string | null;
  filled: number;
}

/** Fills the tokens without an auth method among the next `BATCH_SIZE` ids after `after`, walking the primary key. */
async function fillBatch(trx: Knex.Transaction, after: string | null): Promise<Batch> {
  await trx.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
  const { rows } = await trx.raw<{ rows: Batch[] }>(
    `WITH batch AS (
       SELECT "id" FROM "${TOKENS}" WHERE (?::text IS NULL OR "id" > ?::text) ORDER BY "id" LIMIT ${BATCH_SIZE}
     ),
     filled AS (
       UPDATE "${TOKENS}" AS token SET "authMethod" = identity."authMethod"
       FROM "${IDENTITIES}" AS identity
       WHERE token."id" IN (SELECT "id" FROM batch) AND identity."id" = token."identityId"
         AND token."authMethod" IS NULL AND identity."authMethod" IS NOT NULL
       RETURNING 1
     )
     SELECT (SELECT max("id") FROM batch) AS last, (SELECT count(*)::int FROM filled) AS filled`,
    [after, after]
  );
  return rows[0] ?? { last: null, filled: 0 };
}

/**
 * Walks the tokens once in the order of their ids. The trigger fills every token written after it was created, so a
 * token the walk has passed cannot be left without an auth method. `runBackfill` cannot do this: it walks an integer
 * key, and the ids here are text.
 */
async function fillTokens(knex: Knex): Promise<void> {
  let after: string | null = null;
  let total = 0;
  for (;;) {
    const from: string | null = after;
    const { last, filled }: Batch = await briefly(knex, (trx) => fillBatch(trx, from));
    if (last === null) return;
    total += filled;
    console.log(`Updated ${filled} access tokens in batch <> Total updated: ${total}`);
    after = last;
    await defaultSleep(PAUSE_MS);
  }
}

async function requireAuthMethod(knex: Knex): Promise<void> {
  // ACCESS EXCLUSIVE, for a change to the catalog only: NOT VALID reads no row.
  await briefly(knex, (trx) =>
    trx.raw(`
      ALTER TABLE "${TOKENS}"
        DROP CONSTRAINT IF EXISTS "${CHECK}",
        ADD CONSTRAINT "${CHECK}" CHECK ("authMethod" IS NOT NULL) NOT VALID
    `)
  );
  // SHARE UPDATE EXCLUSIVE lets writes go on while the rows are read, but a VALIDATE waiting for it would hold up the
  // strong locks queued behind it.
  await briefly(knex, (trx) => trx.raw(`ALTER TABLE "${TOKENS}" VALIDATE CONSTRAINT "${CHECK}"`));
  // ACCESS EXCLUSIVE again, but the valid check spares SET NOT NULL from reading the rows. The check has to be dropped in
  // a statement of its own: in one statement Postgres drops it first.
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${TOKENS}" ALTER COLUMN "authMethod" SET NOT NULL`);
    await trx.raw(`ALTER TABLE "${TOKENS}" DROP CONSTRAINT "${CHECK}"`);
  });
}

// Upstream first deleted the tokens of identities without an auth method. Deleting rows needs a person, so this does not:
// such tokens keep no auth method, and VALIDATE then fails before NOT NULL, with nothing lost.
export async function up(knex: Knex): Promise<void> {
  // ACCESS EXCLUSIVE, for changes to the catalog only: a nullable column without a default rewrites no row. The column and
  // the triggers commit together, so from here on no token is written without the auth method of its identity.
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${TOKENS}" ADD COLUMN IF NOT EXISTS "authMethod" varchar(255)`);
    await syncAuthMethods(trx);
  });
  await fillTokens(knex);
  await requireAuthMethod(knex);
}

// Keeps the column and its auth methods, because dropping them would destroy data; `up` can run again on what is left.
export async function down(knex: Knex): Promise<void> {
  await briefly(knex, async (trx) => {
    await trx.raw(`DROP TRIGGER IF EXISTS ${TOKEN_TRIGGER} ON "${TOKENS}"`);
    await trx.raw(`DROP TRIGGER IF EXISTS ${IDENTITY_TRIGGER} ON "${IDENTITIES}"`);
    await trx.raw(`DROP FUNCTION IF EXISTS ${SYNC}()`);
    await trx.raw(`ALTER TABLE "${TOKENS}" DROP CONSTRAINT IF EXISTS "${CHECK}"`);
    if (await trx.schema.hasColumn(TOKENS, "authMethod")) {
      await trx.raw(`ALTER TABLE "${TOKENS}" ALTER COLUMN "authMethod" DROP NOT NULL`);
    }
  });
}
