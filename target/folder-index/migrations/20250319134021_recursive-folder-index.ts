import type { Knex } from "knex";
import type { Client } from "pg";
import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { TableName } from "../../secret-tables.ts";

// CREATE and DROP INDEX CONCURRENTLY cannot run inside a transaction.
export const config = { transaction: false };

// The name Knex gave the index in the original migration, so that the schema stays the same.
const INDEX_NAME = "secret_folders_parentid_name_index";

const BUILD_WAIT_MS = 60_000;

/** Runs `work` on one connection, because a lock_timeout holds only for the session that set it. */
async function withLockTimeout(knex: Knex, work: (client: Client) => Promise<unknown>): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    // Both statements wait for open transactions without blocking a write, so they may wait longer than a write may.
    await client.query("SET lock_timeout = '30s'");
    await work(client);
    await client.query("RESET lock_timeout");
  } finally {
    await knex.client.releaseConnection(client);
  }
}

export async function up(knex: Knex): Promise<void> {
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
  await withLockTimeout(knex, (client) => client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}"`));
}
