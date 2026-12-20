import type { Knex } from "knex";
import type { Client } from "pg";
import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { TableName } from "../../secret-tables.ts";

// CREATE and DROP INDEX CONCURRENTLY cannot run inside a transaction.
export const config = { transaction: false };

// The default name Knex gives an index on these columns, so that the schema is the same as with `t.index()`.
const INDEX_NAME = "secret_folders_parentid_name_index";

const BUILD_WAIT_MS = 60_000;

/** Runs `work` on one connection, because a lock_timeout holds only for the session that set it. */
async function withLockTimeout(knex: Knex, work: (client: Client) => Promise<unknown>): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    // Both statements wait for open transactions that use the table. Past this limit they fail, and can be run again.
    await client.query("SET lock_timeout = '2s'");
    await work(client);
  } finally {
    // This fails only on a lost connection, and must not hide the error that lost it.
    await client.query("RESET lock_timeout").catch(() => undefined);
    await knex.client.releaseConnection(client);
  }
}

async function hasIndexedColumns(knex: Knex): Promise<boolean> {
  return (
    (await knex.schema.hasColumn(TableName.SecretFolder, "parentId")) &&
    (await knex.schema.hasColumn(TableName.SecretFolder, "name"))
  );
}

export async function up(knex: Knex): Promise<void> {
  if (!(await hasIndexedColumns(knex))) return;
  await withLockTimeout(knex, (client) =>
    ensureIndex({
      client,
      name: INDEX_NAME,
      createSql: `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TableName.SecretFolder}" ("parentId", "name")`,
      waitMs: BUILD_WAIT_MS,
    }),
  );
}

export async function down(knex: Knex): Promise<void> {
  if (!(await hasIndexedColumns(knex))) return;
  const index = await knex("pg_indexes").where({ tablename: TableName.SecretFolder, indexname: INDEX_NAME }).first();
  if (index === undefined) return;
  await withLockTimeout(knex, (client) => client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}"`));
}
