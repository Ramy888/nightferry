import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { TableName } from "../../secret-tables.ts";

export const config = { transaction: false };

const TABLE = `"${TableName.ResourceMetadata}"`;
const BUILD_WAIT_MS = 10_000;

interface Link {
  /** Added and dropped in one statement, so the first one tells whether all of them exist. */
  columns: { name: string; type: string }[];
  foreignKey: string;
  references: string;
  index: string;
}

// The foreign keys keep the names the original migration gave them: what Knex generates, as Postgres stores it in 63 bytes.
// `up` finds a constraint by this name when it runs again. `down` needs no name: dropping a column drops its foreign key too.
const LINKS: Link[] = [
  {
    columns: [{ name: "certificateId", type: "uuid" }],
    foreignKey: "resource_metadata_certificateid_foreign",
    references: `"${TableName.Certificate}" ("id")`,
    index: "idx_resource_metadata_certificate_id",
  },
  {
    columns: [
      { name: "certificateRequestId", type: "uuid" },
      { name: "certificateRequestCreatedAt", type: "timestamptz" },
    ],
    foreignKey: "resource_metadata_certificaterequestid_certificaterequestcreate",
    references: `"${TableName.CertificateRequests}" ("id", "createdAt")`,
    index: "idx_resource_metadata_certificate_request_id",
  },
];

const COLUMN_SQL = `SELECT 1 FROM pg_attribute WHERE attrelid = '${TABLE}'::regclass AND attname = $1 AND NOT attisdropped`;
const CONSTRAINT_SQL = `SELECT 1 FROM pg_constraint WHERE conrelid = '${TABLE}'::regclass AND conname = $1`;

async function exists(client: Client, sql: string, name: string): Promise<boolean> {
  return (await client.query(sql, [name])).rowCount === 1;
}

/** Without a transaction every query may get another connection of the pool, and a timeout holds for one connection only. */
async function withTimeouts(knex: Knex, use: (client: Client) => Promise<void>): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    await client.query("SET lock_timeout = '2s'");
    await client.query("SET statement_timeout = '10s'");
    await use(client);
  } finally {
    // On a lost connection this fails too, and must not hide the error that came first.
    await client.query("RESET lock_timeout; RESET statement_timeout").catch(() => undefined);
    await knex.client.releaseConnection(client);
  }
}

async function addLink(client: Client, { columns, foreignKey, references }: Link): Promise<void> {
  if (!(await exists(client, COLUMN_SQL, columns[0]!.name))) {
    const added = columns.map(({ name, type }) => `ADD COLUMN "${name}" ${type}`);
    await client.query(`ALTER TABLE ${TABLE} ${added.join(", ")}`);
  }
  if (!(await exists(client, CONSTRAINT_SQL, foreignKey))) {
    const names = columns.map(({ name }) => `"${name}"`);
    await client.query(
      `ALTER TABLE ${TABLE} ADD CONSTRAINT "${foreignKey}"
       FOREIGN KEY (${names.join(", ")}) REFERENCES ${references} ON DELETE CASCADE NOT VALID`,
    );
  }
  // Does nothing when an earlier run has validated it.
  await client.query(`ALTER TABLE ${TABLE} VALIDATE CONSTRAINT "${foreignKey}"`);
}

async function dropLink(client: Client, { columns }: Link): Promise<void> {
  if (!(await exists(client, COLUMN_SQL, columns[0]!.name))) return;
  const dropped = columns.map(({ name }) => `DROP COLUMN "${name}"`);
  await client.query(`ALTER TABLE ${TABLE} ${dropped.join(", ")}`);
}

export async function up(knex: Knex): Promise<void> {
  await withTimeouts(knex, async (client) => {
    for (const link of LINKS) await addLink(client, link);
    for (const { index, columns } of LINKS) {
      await ensureIndex({
        client,
        name: index,
        createSql: `CREATE INDEX CONCURRENTLY "${index}" ON ${TABLE} ("${columns[0]!.name}")`,
        waitMs: BUILD_WAIT_MS,
      });
    }
  });
}

export async function down(knex: Knex): Promise<void> {
  await withTimeouts(knex, async (client) => {
    const links = LINKS.toReversed();
    for (const { index } of links) await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${index}"`);
    for (const link of links) await dropLink(client, link);
  });
}
