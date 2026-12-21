import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { TableName } from "../../tables.ts";

// Postgres refuses CREATE and DROP INDEX CONCURRENTLY inside a transaction. Each build commits on its own, so an
// interrupted run leaves each index done, missing or invalid, and ensureIndex finishes or rebuilds it on the next run.
export const config = { transaction: false };

const MIGRATION_TIMEOUT = 30 * 60 * 1000; // 30 minutes

// How long ensureIndex waits for a build of the same index that is already in progress before it gives up.
const WAIT_FOR_BUILD_MS = 10 * 60_000;

// iat means IdentityAccessToken
export const INDEXES = [
  { name: "idx_iat_identity_id", column: "identityId" },
  { name: "idx_iat_ua_client_secret_id", column: "identityUAClientSecretId" },
];

export const createSql = ({ name, column }: { name: string; column: string }): string =>
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON ${TableName.IdentityAccessToken} ("${column}")`;

export const dropSql = (name: string): string => `DROP INDEX CONCURRENTLY IF EXISTS ${name}`;

// One pinned connection, so that the session's statement_timeout applies to the statements that follow it.
async function withLongTimeout(knex: Knex, work: (client: Client) => Promise<void>): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    const result = await client.query<{ statement_timeout: string }>("SHOW statement_timeout");
    const originalTimeout = result.rows[0]!.statement_timeout;
    try {
      await client.query(`SET statement_timeout = ${MIGRATION_TIMEOUT}`);
      await work(client);
    } finally {
      await client.query("SELECT set_config('statement_timeout', $1, false)", [originalTimeout]);
    }
  } finally {
    await knex.client.releaseConnection(client);
  }
}

// The builds and drops hold SHARE UPDATE EXCLUSIVE, which lets writes go on, also while they wait for it, so they need
// no lock_timeout: one would only leave an invalid index behind.
export async function up(knex: Knex): Promise<void> {
  await withLongTimeout(knex, async (client) => {
    for (const index of INDEXES) {
      await ensureIndex({ client, name: index.name, createSql: createSql(index), waitMs: WAIT_FOR_BUILD_MS });
    }
  });
}

export async function down(knex: Knex): Promise<void> {
  await withLongTimeout(knex, async (client) => {
    for (const { name } of INDEXES) await client.query(dropSql(name));
  });
}
