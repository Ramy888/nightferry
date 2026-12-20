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

// SHARE UPDATE EXCLUSIVE, which lets writes go on, also while it is waited for. A lock_timeout here would only leave an
// invalid index behind.
export async function up(knex: Knex): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    for (const index of [CERTIFICATE_ID_INDEX, ...PARTIAL_FK_INDEXES]) {
      if (!(await canBuild(knex, index))) continue;
      await ensureIndex({ client, name: index.name, createSql: createSql(index), waitMs: WAIT_FOR_BUILD_MS });
    }
  } finally {
    await knex.client.releaseConnection(client);
  }
}

// Lets writes go on, as the builds do.
export async function down(knex: Knex): Promise<void> {
  for (const { name } of [...PARTIAL_FK_INDEXES, CERTIFICATE_ID_INDEX]) {
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${quote(name)}`);
  }
}
