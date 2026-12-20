import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { TableName } from "../../tables.ts";

// Also the lock_timeout: a concurrent build or drop waits for older transactions, and a shorter limit would cut it off and
// leave an invalid index. No write queues behind that wait.
const MIGRATION_TIMEOUT = 30 * 60 * 1000; // 30 minutes

// iat means IdentityAccessToken
const INDEXES = [
  { name: "idx_iat_identity_id", column: "identityId" },
  { name: "idx_iat_ua_client_secret_id", column: "identityUAClientSecretId" },
];

// CONCURRENTLY is not allowed inside a transaction.
export const config = { transaction: false };

/** Runs `work` on one connection, because the timeouts belong to the session and Knex's pool may switch between queries. */
async function withTimeouts(knex: Knex, work: (client: Client) => Promise<void>): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    const { rows } = await client.query<{ statement: string; lock: string }>(
      "SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock",
    );
    const original = rows[0]!;
    try {
      await client.query(`SET statement_timeout = ${MIGRATION_TIMEOUT}`);
      await client.query(`SET lock_timeout = ${MIGRATION_TIMEOUT}`);
      await work(client);
    } finally {
      await client.query(`SET statement_timeout = '${original.statement}'`);
      await client.query(`SET lock_timeout = '${original.lock}'`);
    }
  } finally {
    await knex.client.releaseConnection(client);
  }
}

export async function up(knex: Knex): Promise<void> {
  await withTimeouts(knex, async (client) => {
    for (const { name, column } of INDEXES) {
      await ensureIndex({
        client,
        name,
        createSql: `CREATE INDEX CONCURRENTLY ${name} ON ${TableName.IdentityAccessToken} ("${column}")`,
        waitMs: MIGRATION_TIMEOUT,
      });
    }
  });
}

export async function down(knex: Knex): Promise<void> {
  await withTimeouts(knex, async (client) => {
    for (const { name } of INDEXES) {
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
    }
  });
}
