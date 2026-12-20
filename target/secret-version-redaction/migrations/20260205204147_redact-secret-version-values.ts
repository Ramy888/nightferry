import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { briefly } from "../../certificates/online.ts";
import { TableName } from "../../tables.ts";

// Every step commits on its own, so no lock outlives its step, and every step can run again after an interruption.
// Postgres also refuses to build or drop an index CONCURRENTLY inside a transaction.
export const config = { transaction: false };

const TABLE = TableName.SecretVersionV2;

// The names Knex gave these in upstream's migration, so that the schema stays the same.
export const PARENT_INDEX = "secret_versions_v2_parentversionid_index";
export const FOREIGN_KEYS = [
  { name: "secret_versions_v2_parentversionid_foreign", column: "parentVersionId", parent: TableName.SecretVersionV2 },
  { name: "secret_versions_v2_redactedbyuserid_foreign", column: "redactedByUserId", parent: TableName.Users },
];

// A build whose migration was killed can still be running in the database.
const WAIT_FOR_BUILD_MS = 10 * 60_000;

// ACCESS EXCLUSIVE, for a change to the catalog only. Nullable columns without a default rewrite no row, and since
// Postgres 11 neither does a constant default: existing rows read it as false without being written, so
// "isRedacted" needs no backfill and can be NOT NULL at once. The running release leaves it out and gets the default.
async function addColumns(knex: Knex): Promise<void> {
  await briefly(knex, (trx) =>
    trx.raw(`
      ALTER TABLE "${TABLE}"
        ADD COLUMN IF NOT EXISTS "parentVersionId" uuid,
        ADD COLUMN IF NOT EXISTS "isRedacted" boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS "redactedAt" timestamptz,
        ADD COLUMN IF NOT EXISTS "redactedByUserId" uuid
    `),
  );
}

// Weak locks that let writes go on, also while they are waited for. A lock_timeout here would only leave an invalid
// index behind.
async function buildParentIndex(knex: Knex): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    await ensureIndex({
      client,
      name: PARENT_INDEX,
      createSql: `CREATE INDEX CONCURRENTLY "${PARENT_INDEX}" ON "${TABLE}" ("parentVersionId")`,
      waitMs: WAIT_FOR_BUILD_MS,
    });
  } finally {
    await knex.client.releaseConnection(client);
  }
}

// Adding the key is skipped when it already exists, but the VALIDATE CONSTRAINT after it runs unconditionally, so a key
// an interrupted run left NOT VALID is validated afterwards.
async function ensureForeignKey(knex: Knex, key: (typeof FOREIGN_KEYS)[number]): Promise<void> {
  // SHARE ROW EXCLUSIVE on both tables, which blocks writes, but only for a change to the catalog: NOT VALID reads no row.
  await briefly(knex, async (trx) => {
    const { rows } = await trx.raw<{ rows: unknown[] }>(
      "SELECT 1 FROM pg_constraint WHERE conrelid = ?::regclass AND conname = ?",
      [TABLE, key.name],
    );
    if (rows.length > 0) return;
    await trx.raw(`
      ALTER TABLE "${TABLE}" ADD CONSTRAINT "${key.name}" FOREIGN KEY ("${key.column}")
      REFERENCES "${key.parent}" ("id") ON DELETE SET NULL NOT VALID
    `);
  });
  // SHARE UPDATE EXCLUSIVE lets writes go on while the rows are read. Does nothing to a valid key.
  await knex.raw(`ALTER TABLE "${TABLE}" VALIDATE CONSTRAINT "${key.name}"`);
}

export async function up(knex: Knex): Promise<void> {
  await addColumns(knex);
  // Before the keys, because deleting a version looks for the versions that name it as their parent.
  await buildParentIndex(knex);
  for (const key of FOREIGN_KEYS) await ensureForeignKey(knex, key);
}

// Keeps the columns and what the next release wrote in them; the running release ignores them, and "isRedacted" has a
// default. Dropping them is destructive, so it is in `../contract/`, for a person to run.
export async function down(knex: Knex): Promise<void> {
  // SHARE ROW EXCLUSIVE, for a change to the catalog only.
  await briefly(knex, async (trx) => {
    for (const { name } of FOREIGN_KEYS) await trx.raw(`ALTER TABLE "${TABLE}" DROP CONSTRAINT IF EXISTS "${name}"`);
  });
  // Lets writes go on.
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${PARENT_INDEX}"`);
}
