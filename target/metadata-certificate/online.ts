import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex, type IndexOutcome } from "../../src/backfill/index-state.ts";
import { briefly } from "../certificates/online.ts";
import { TableName } from "../secret-tables.ts";

const TABLE = TableName.ResourceMetadata;

export const COLUMNS = [
  { name: "certificateId", type: "uuid" },
  { name: "certificateRequestId", type: "uuid" },
  { name: "certificateRequestCreatedAt", type: "timestamptz" },
] as const;

export interface IndexSpec {
  name: string;
  column: string;
}

// Knex's names for upstream's `tb.index(...)`.
export const INDEXES: IndexSpec[] = [
  { name: "resource_metadata_certificateid_index", column: "certificateId" },
  { name: "resource_metadata_certificaterequestid_index", column: "certificateRequestId" },
];

export interface ForeignKeySpec {
  name: string;
  columns: string[];
  table: string;
  references: string[];
}

export const FOREIGN_KEYS: ForeignKeySpec[] = [
  { name: "resource_metadata_certificateid_foreign", columns: ["certificateId"], table: TableName.Certificate, references: ["id"] },
  {
    name: "resource_metadata_certificaterequest_foreign",
    columns: ["certificateRequestId", "certificateRequestCreatedAt"],
    table: TableName.CertificateRequests,
    references: ["id", "createdAt"],
  },
];

// A build whose migration was killed can still be running in the database.
const WAIT_FOR_BUILD_MS = 10 * 60_000;

export const quote = (identifier: string): string => `"${identifier.replaceAll('"', '""')}"`;
const list = (identifiers: string[]): string => identifiers.map(quote).join(", ");
const literal = (text: string): string => `'${text.replaceAll("'", "''")}'`;

/** ACCESS EXCLUSIVE, for a change to the catalog only: a nullable column without a default rewrites no row. */
export function addColumns(knex: Knex): Promise<void> {
  return briefly(knex, async (trx) => {
    for (const { name, type } of COLUMNS) {
      await trx.raw(`ALTER TABLE ${quote(TABLE)} ADD COLUMN IF NOT EXISTS ${quote(name)} ${type}`);
    }
  });
}

export const createIndexSql = ({ name, column }: IndexSpec): string =>
  `CREATE INDEX CONCURRENTLY ${quote(name)} ON ${quote(TABLE)} (${quote(column)})`;

/**
 * SHARE UPDATE EXCLUSIVE, which lets writes go on, also while it is waited for. A lock_timeout here would only leave an
 * invalid index behind; `ensureIndex` rebuilds one an interrupted run left so.
 */
export async function buildIndexes(knex: Knex): Promise<IndexOutcome[]> {
  const client: Client = await knex.client.acquireConnection();
  try {
    const outcomes: IndexOutcome[] = [];
    for (const index of INDEXES) {
      outcomes.push(await ensureIndex({ client, name: index.name, createSql: createIndexSql(index), waitMs: WAIT_FOR_BUILD_MS }));
    }
    return outcomes;
  } finally {
    await knex.client.releaseConnection(client);
  }
}

export async function dropIndexes(knex: Knex): Promise<void> {
  for (const { name } of INDEXES) await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${quote(name)}`);
}

// Postgres has no ADD CONSTRAINT IF NOT EXISTS.
export const addForeignKeySql = ({ name, columns, table, references }: ForeignKeySpec): string => `
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = ${literal(quote(TABLE))}::regclass AND conname = ${literal(name)}) THEN
      ALTER TABLE ${quote(TABLE)} ADD CONSTRAINT ${quote(name)} FOREIGN KEY (${list(columns)})
        REFERENCES ${quote(table)} (${list(references)}) ON DELETE CASCADE NOT VALID;
    END IF;
  END
  $$`;

/**
 * SHARE ROW EXCLUSIVE on both tables, for a change to the catalog only: NOT VALID reads no row. Each key in a transaction
 * of its own, so a write to `certificates` waits for one at most.
 */
export async function addForeignKeys(knex: Knex): Promise<void> {
  for (const key of FOREIGN_KEYS) await briefly(knex, (trx) => trx.raw(addForeignKeySql(key)));
}

/** SHARE UPDATE EXCLUSIVE on resource_metadata and ROW SHARE on the referenced table: writes go on while rows are read. */
export async function validateForeignKeys(knex: Knex): Promise<void> {
  for (const { name } of FOREIGN_KEYS) {
    await briefly(knex, (trx) => trx.raw(`ALTER TABLE ${quote(TABLE)} VALIDATE CONSTRAINT ${quote(name)}`));
  }
}

export async function dropForeignKeys(knex: Knex): Promise<void> {
  for (const { name } of FOREIGN_KEYS) {
    await briefly(knex, (trx) => trx.raw(`ALTER TABLE ${quote(TABLE)} DROP CONSTRAINT IF EXISTS ${quote(name)}`));
  }
}
