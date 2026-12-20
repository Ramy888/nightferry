import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { TableName } from "../../tables.ts";

// Every index is built and dropped CONCURRENTLY, which Postgres refuses inside a transaction. Each statement commits on
// its own, so an interrupted run leaves the indexes before it done and can run again.
export const config = { transaction: false };

interface IndexSpec {
  table: string;
  columns: string[];
  name: string;
  /** Only rows where this column is set, as upstream's `whereNotNull` predicate. */
  partialOn?: string;
}

export const CERTIFICATE_ID_INDEX: IndexSpec = {
  table: TableName.CertificateRequests,
  columns: ["certificateId", "createdAt"],
  name: "certificate_requests_certificate_id_created_at_idx"
};

export const PARTIAL_FK_INDEXES: IndexSpec[] = [
  { table: TableName.CertificateRequests, columns: ["caId"], name: "certificate_requests_caid_idx", partialOn: "caId" },
  {
    table: TableName.CertificateRequests,
    columns: ["profileId"],
    name: "certificate_requests_profileid_idx",
    partialOn: "profileId"
  },
  {
    table: TableName.CertificateRequests,
    columns: ["applicationId"],
    name: "certificate_requests_applicationid_idx",
    partialOn: "applicationId"
  },
  { table: TableName.Certificate, columns: ["caId"], name: "certificates_caid_idx", partialOn: "caId" }
];

// A build whose migration was killed can still be running in the database.
const WAIT_FOR_BUILD_MS = 10 * 60_000;

const quote = (identifier: string): string => `"${identifier.replaceAll('"', '""')}"`;

// The predicate is in parentheses as Postgres prints it, so that an index already there compares equal.
export function createSql({ table, columns, name, partialOn }: IndexSpec): string {
  const predicate = partialOn === undefined ? "" : ` WHERE (${quote(partialOn)} IS NOT NULL)`;
  return `CREATE INDEX CONCURRENTLY ${quote(name)} ON ${quote(table)} (${columns.map(quote).join(", ")})${predicate}`;
}

// As upstream, an index whose table or columns are not there is skipped.
async function canBuild(knex: Knex, { table, columns }: IndexSpec): Promise<boolean> {
  if (!(await knex.schema.hasTable(table))) return false;
  for (const column of columns) {
    if (!(await knex.schema.hasColumn(table, column))) return false;
  }
  return true;
}

// Which indexes this migration built, so that down leaves alone one that was there before it ran.
export const BOOKKEEPING_TABLE = "migration_created_indexes";
export const MIGRATION_ID = "20260608123213_add-certificate-requests-certificate-id-index";

async function record(client: Client, name: string): Promise<void> {
  await client.query(
    `INSERT INTO ${BOOKKEEPING_TABLE} (migration_id, index_name) SELECT $1::text, $2::text
     WHERE NOT EXISTS (SELECT 1 FROM ${BOOKKEEPING_TABLE} WHERE migration_id = $1 AND index_name = $2)`,
    [MIGRATION_ID, name]
  );
}

async function indexExists(client: Client, name: string): Promise<boolean> {
  const { rows } = await client.query<{ found: boolean }>("SELECT to_regclass($1) IS NOT NULL AS found", [quote(name)]);
  return rows[0]!.found;
}

// SHARE UPDATE EXCLUSIVE, which lets writes go on, also while it is waited for. A lock_timeout here would only leave an
// invalid index behind.
export async function up(knex: Knex): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${BOOKKEEPING_TABLE} (migration_id text NOT NULL, index_name text NOT NULL, created_at timestamptz DEFAULT now())`
    );
    for (const index of [CERTIFICATE_ID_INDEX, ...PARTIAL_FK_INDEXES]) {
      if (!(await canBuild(knex, index))) continue;
      // Recorded before the build too, so that a run killed between the build and the record still owns the index.
      if (!(await indexExists(client, index.name))) await record(client, index.name);
      const outcome = await ensureIndex({ client, name: index.name, createSql: createSql(index), waitMs: WAIT_FOR_BUILD_MS });
      if (outcome !== "adopted") await record(client, index.name);
    }
  } finally {
    await knex.client.releaseConnection(client);
  }
}

// Lets writes go on, as the builds do. Each row is deleted after its drop, so an interrupted down can run again.
export async function down(knex: Knex): Promise<void> {
  const { rows: table } = await knex.raw<{ rows: { found: boolean }[] }>("SELECT to_regclass(?) IS NOT NULL AS found", [
    BOOKKEEPING_TABLE
  ]);
  if (!table[0]!.found) return;
  const { rows } = await knex.raw<{ rows: { index_name: string }[] }>(
    `SELECT index_name FROM ${BOOKKEEPING_TABLE} WHERE migration_id = ?`,
    [MIGRATION_ID]
  );
  const created = new Set(rows.map(({ index_name }) => index_name));
  for (const { name } of [...PARTIAL_FK_INDEXES, CERTIFICATE_ID_INDEX]) {
    if (!created.has(name)) continue;
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${quote(name)}`);
    await knex.raw(`DELETE FROM ${BOOKKEEPING_TABLE} WHERE migration_id = ? AND index_name = ?`, [MIGRATION_ID, name]);
  }
}
