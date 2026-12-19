import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { TableName } from "../../tables.ts";

interface Index {
  name: string;
  table: string;
  columns: string[];
  where?: string;
}

const notNullIndex = (table: string, column: string, name: string): Index => ({
  name,
  table,
  columns: [column],
  where: `"${column}" IS NOT NULL`,
});

const INDEXES: Index[] = [
  {
    name: "certificate_requests_certificate_id_created_at_idx",
    table: TableName.CertificateRequests,
    columns: ["certificateId", "createdAt"],
  },
  notNullIndex(TableName.CertificateRequests, "caId", "certificate_requests_caid_idx"),
  notNullIndex(TableName.CertificateRequests, "profileId", "certificate_requests_profileid_idx"),
  notNullIndex(TableName.CertificateRequests, "applicationId", "certificate_requests_applicationid_idx"),
  notNullIndex(TableName.Certificate, "caId", "certificates_caid_idx"),
];

// A concurrent build also waits, under lock_timeout, for every transaction that is already writing to the table.
const LOCK_TIMEOUT = "5s";
// Bounds a whole build, so it has to leave room for a large table under load.
const STATEMENT_TIMEOUT = "10min";
const RUNNING_BUILD_WAIT_MS = 60_000;

// CREATE and DROP INDEX CONCURRENTLY cannot run inside a transaction.
export const config = { transaction: false };

const createSql = ({ name, table, columns, where }: Index): string => {
  const keys = columns.map((column) => `"${column}"`).join(", ");
  const predicate = where === undefined ? "" : ` WHERE (${where})`;
  return `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}" ON "${table}" (${keys})${predicate}`;
};

async function hasColumns(knex: Knex, { table, columns }: Index): Promise<boolean> {
  if (!(await knex.schema.hasTable(table))) return false;
  for (const column of columns) {
    if (!(await knex.schema.hasColumn(table, column))) return false;
  }
  return true;
}

async function setTimeouts(client: Client, lock: string, statement: string): Promise<void> {
  await client.query("SELECT set_config('lock_timeout', $1, false), set_config('statement_timeout', $2, false)", [lock, statement]);
}

/** Lends one connection of the pool, with timeouts that are put back before it returns there. */
async function withTimeouts(knex: Knex, use: (client: Client) => Promise<void>): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    const { rows } = await client.query<{ lock: string; statement: string }>(
      "SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement",
    );
    const before = rows[0]!;
    try {
      await setTimeouts(client, LOCK_TIMEOUT, STATEMENT_TIMEOUT);
      await use(client);
    } finally {
      await setTimeouts(client, before.lock, before.statement);
    }
  } finally {
    await knex.client.releaseConnection(client);
  }
}

export async function up(knex: Knex): Promise<void> {
  const wanted: Index[] = [];
  for (const index of INDEXES) {
    if (await hasColumns(knex, index)) wanted.push(index);
  }
  await withTimeouts(knex, async (client) => {
    for (const index of wanted) {
      await ensureIndex({ client, name: index.name, createSql: createSql(index), waitMs: RUNNING_BUILD_WAIT_MS });
    }
  });
}

export async function down(knex: Knex): Promise<void> {
  await withTimeouts(knex, async (client) => {
    for (const { name } of INDEXES.toReversed()) {
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);
    }
  });
}
