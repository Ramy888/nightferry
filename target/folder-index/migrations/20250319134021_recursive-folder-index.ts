import type { Knex } from "knex";
import type { Client } from "pg";
import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { TableName } from "../../secret-tables.ts";

// Postgres refuses to build or drop an index CONCURRENTLY inside a transaction.
export const config = { transaction: false };

// The name Knex gave the index in upstream's migration, so that the schema stays the same.
const INDEX = "secret_folders_parentid_name_index";

// A build whose migration was killed can still be running in the database.
const WAIT_FOR_BUILD_MS = 10 * 60_000;

// Neither statement has a lock_timeout: their locks on the table let writes go on, also while they wait for a
// transaction to end, and a timeout there would only leave an invalid index behind.
export async function up(knex: Knex): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    await ensureIndex({
      client,
      name: INDEX,
      createSql: `CREATE INDEX CONCURRENTLY "${INDEX}" ON "${TableName.SecretFolder}" ("parentId", "name")`,
      waitMs: WAIT_FOR_BUILD_MS,
    });
  } finally {
    await knex.client.releaseConnection(client);
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${INDEX}"`);
}
