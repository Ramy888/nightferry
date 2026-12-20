import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { TableName } from "../../tables.ts";

// Set here and used in the raw SQL below, not derived by Knex. Another name would change the schema this migration delivers.
const INDEX_NAME = "secret_versions_v2_folderid_index";
const BUILD_WAIT_MS = 10 * 60_000;

// CREATE and DROP INDEX CONCURRENTLY cannot run in a transaction.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.SecretVersionV2, "folderId"))) return;
  const client: Client = await knex.client.acquireConnection();
  try {
    await ensureIndex({
      client,
      name: INDEX_NAME,
      createSql: `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TableName.SecretVersionV2}" ("folderId")`,
      waitMs: BUILD_WAIT_MS,
    });
  } finally {
    await knex.client.releaseConnection(client);
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn(TableName.SecretVersionV2, "folderId")) {
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}"`);
  }
}
