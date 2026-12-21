import type { Knex } from "knex";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { close, connect, defaultSleep } from "../../../src/rehearsal/db.ts";
import { briefly } from "../../certificates/online.ts";
import { connectionUrl } from "../../event-outbox/online.ts";
import { TableName } from "../../tables.ts";

// Every step commits on its own, so no lock outlives its step, and every step can run again after an interruption.
// Postgres also refuses to build or drop an index CONCURRENTLY inside a transaction.
export const config = { transaction: false };

const TABLE = TableName.Users;

export const INDEX = `${TABLE}_lower_username_idx`;

// `username` is a varchar, so Postgres stores and prints the expression with the cast however it was written, also for
// upstream's `lower(username)`. ensureIndex compares the text, so the cast is written here too, or it would refuse the
// index upstream's migration may already have built.
export const CREATE_INDEX_SQL = `CREATE INDEX CONCURRENTLY ${INDEX} ON ${TABLE} (lower((username)::text))`;

export const DROP_INDEX_SQL = `DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`;

// A build whose migration was killed can still be running in the database.
const WAIT_FOR_BUILD_MS = 10 * 60_000;

export const BATCH_SIZE = 1000;

// Lets the app's updates of a user that a batch held go first.
const PAUSE_MS = 50;

// Upstream leaves a username as it is when another user, a ghost too, has it in another case. The index above makes this
// a lookup per row.
const USERNAME_FREE = `NOT EXISTS (
  SELECT FROM "${TABLE}" AS twin
  WHERE lower(twin."username") = lower(person."username") AND twin."id" <> person."id"
)`;

interface Change {
  set: string;
  where: string;
}

// Upstream lowers every email that is not a ghost's; rows already in lower case are left unwritten.
const LOWER_EMAIL: Change = { set: `"email" = lower(person."email")`, where: `person."email" <> lower(person."email")` };

const LOWER_USERNAME: Change = {
  set: `"username" = CASE WHEN ${USERNAME_FREE} THEN lower(person."username") ELSE person."username" END`,
  where: `(person."username" <> lower(person."username") AND ${USERNAME_FREE})`,
};

// Weak locks that let writes go on, also while they are waited for. A lock_timeout here would only leave an invalid
// index behind. The build, and the wait for one a killed run left going, happen on a connection of their own, so they
// take no connection from the pool the batches use; closing it ends the build if the migration is stopped.
async function buildIndex(knex: Knex): Promise<void> {
  const client = await connect(connectionUrl(knex));
  try {
    await ensureIndex({ client, name: INDEX, createSql: CREATE_INDEX_SQL, waitMs: WAIT_FOR_BUILD_MS });
  } finally {
    await close(client);
  }
}

/** Lowers the users among the next `BATCH_SIZE` ids after `after`, and returns the last of those ids. */
async function lowerBatch(knex: Knex, changes: Change[], after: string | null): Promise<string | null> {
  // Row locks on one batch, for one short transaction; `briefly` gives up a lock the app holds and tries again.
  return briefly(knex, async (trx) => {
    const { rows } = await trx.raw<{ rows: { last: string | null }[] }>(
      `SELECT "id"::text AS last FROM (
         SELECT "id" FROM "${TABLE}" WHERE (?::uuid IS NULL OR "id" > ?::uuid) ORDER BY "id" LIMIT ${BATCH_SIZE}
       ) AS batch ORDER BY "id" DESC LIMIT 1`,
      [after, after],
    );
    const last = rows[0]?.last ?? null;
    if (last === null) return null;
    await trx.raw(
      `UPDATE "${TABLE}" AS person SET ${changes.map(({ set }) => set).join(", ")}
       WHERE (?::uuid IS NULL OR person."id" > ?::uuid) AND person."id" <= ?::uuid AND NOT person."isGhost"
         AND (${changes.map(({ where }) => where).join(" OR ")})`,
      [after, after, last],
    );
    return last;
  });
}

// Walks the users in id order. Rows lowered by an interrupted run no longer match, so a new run only passes over them.
async function lowerUsers(knex: Knex, changes: Change[]): Promise<void> {
  if (changes.length === 0) return;
  let after = await lowerBatch(knex, changes, null);
  while (after !== null) {
    await defaultSleep(PAUSE_MS);
    after = await lowerBatch(knex, changes, after);
  }
}

export async function up(knex: Knex): Promise<void> {
  const hasEmail = await knex.schema.hasColumn(TABLE, "email");
  const hasUsername = await knex.schema.hasColumn(TABLE, "username");
  // Before the usernames, whose check for another user with the same name uses it.
  if (hasUsername) await buildIndex(knex);
  const changes: Change[] = [];
  if (hasEmail) changes.push(LOWER_EMAIL);
  if (hasUsername) changes.push(LOWER_USERNAME);
  await lowerUsers(knex, changes);
}

// Like upstream's, leaves the emails and usernames in lower case.
export async function down(knex: Knex): Promise<void> {
  const hasUsername = await knex.schema.hasColumn(TABLE, "username");
  // Lets writes go on.
  if (hasUsername) await knex.raw(DROP_INDEX_SQL);
}
