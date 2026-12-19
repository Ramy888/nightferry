import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { defaultSleep, errorCode } from "../../../src/rehearsal/db.ts";
import { TableName } from "../../tables.ts";

export const config = { transaction: false };

// Writes queue behind a strong lock that is waiting, so it gives up quickly and lets them pass before it tries again.
const STRONG_LOCK_TIMEOUT = "100ms";
const ATTEMPTS = 50;
const PAUSE_MS = 100;
// Validating takes SHARE UPDATE EXCLUSIVE, which lets writes through but not a vacuum or another schema change. Longer than
// Postgres's `deadlock_timeout` of 1 s, after which an autovacuum that is in the way is cancelled.
const VALIDATE_LOCK_TIMEOUT = "2s";
// Building or dropping an index CONCURRENTLY takes the same lock, then waits for every older transaction without blocking writes.
const INDEX_LOCK_TIMEOUT = "60s";
const RUNNING_BUILD_WAIT_MS = 600_000;

const RETRYABLE = new Set(["55P03", "40P01"]);

const VERSIONS = `"${TableName.SecretVersionV2}"`;
const PARENT_INDEX = "secret_versions_v2_parentversionid_index";

// The default has to be there from the start: the running release inserts versions without naming `isRedacted`.
// Postgres keeps a constant default in the catalog, so no row is rewritten, scanned or given a new `updatedAt`.
const COLUMNS = [
  { name: "redactedAt", type: "timestamptz" },
  { name: "isRedacted", type: "boolean NOT NULL DEFAULT false" },
  { name: "redactedByUserId", type: "uuid" },
  { name: "parentVersionId", type: "uuid" },
];

const FOREIGN_KEYS = [
  { name: "secret_versions_v2_parentversionid_foreign", column: "parentVersionId", parent: TableName.SecretVersionV2 },
  { name: "secret_versions_v2_redactedbyuserid_foreign", column: "redactedByUserId", parent: TableName.Users },
];

/** Lends one connection of the pool, because `lock_timeout` belongs to a session. */
async function withConnection(knex: Knex, use: (client: Client) => Promise<void>): Promise<void> {
  // In a transaction every lock would be kept to the end, whatever `config` above asked for.
  if (knex.isTransaction) throw new Error("this migration must run outside a transaction");
  const client: Client = await knex.client.acquireConnection();
  try {
    await use(client);
  } finally {
    // On a lost connection this fails too, and must not hide the first error.
    await client.query("RESET lock_timeout").catch(() => undefined);
    await knex.client.releaseConnection(client);
  }
}

const waitPatiently = (client: Client) => client.query(`SET lock_timeout = '${INDEX_LOCK_TIMEOUT}'`);

async function alterVersions(client: Client, change: string, lockTimeout = STRONG_LOCK_TIMEOUT): Promise<void> {
  await client.query(`SET lock_timeout = '${lockTimeout}'`);
  for (let attempt = 1; ; attempt++) {
    try {
      await client.query(`ALTER TABLE ${VERSIONS} ${change}`);
      return;
    } catch (error) {
      if (!RETRYABLE.has(errorCode(error) ?? "") || attempt >= ATTEMPTS) throw error;
      await defaultSleep(PAUSE_MS);
    }
  }
}

async function hasConstraint(client: Client, name: string): Promise<boolean> {
  const { rows } = await client.query("SELECT 1 FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2", [
    VERSIONS,
    name,
  ]);
  return rows.length > 0;
}

export async function up(knex: Knex): Promise<void> {
  await withConnection(knex, async (client) => {
    for (const { name, type } of COLUMNS) {
      if (!(await knex.schema.hasColumn(TableName.SecretVersionV2, name))) {
        await alterVersions(client, `ADD COLUMN "${name}" ${type}`);
      }
    }

    await waitPatiently(client);
    await ensureIndex({
      client,
      name: PARENT_INDEX,
      createSql: `CREATE INDEX CONCURRENTLY "${PARENT_INDEX}" ON ${VERSIONS} ("parentVersionId")`,
      waitMs: RUNNING_BUILD_WAIT_MS,
    });

    for (const { name, column, parent } of FOREIGN_KEYS) {
      if (!(await hasConstraint(client, name))) {
        await alterVersions(
          client,
          `ADD CONSTRAINT "${name}" FOREIGN KEY ("${column}") REFERENCES "${parent}" ("id") ON DELETE SET NULL NOT VALID`,
        );
      }
      await alterVersions(client, `VALIDATE CONSTRAINT "${name}"`, VALIDATE_LOCK_TIMEOUT);
    }
  });
}

/** Keeps the columns: the next release may still write them, the running one ignores them, and `up` adopts them again. */
export async function down(knex: Knex): Promise<void> {
  await withConnection(knex, async (client) => {
    for (const { name } of FOREIGN_KEYS) {
      if (await hasConstraint(client, name)) await alterVersions(client, `DROP CONSTRAINT "${name}"`);
    }

    await waitPatiently(client);
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${PARENT_INDEX}"`);
  });
}
