import type { Knex } from "knex";
import { CertificateTableName as TableName } from "../../certificate-slice.ts";
import { alterOnline } from "../online.ts";

export const config = { transaction: false };

const COLUMNS = [
  { table: TableName.CertificateAuthority, column: "activeCaCertId", type: "uuid" },
  { table: TableName.CertificateAuthorityCert, column: "version", type: "integer" },
  { table: TableName.CertificateAuthorityCert, column: "caSecretId", type: "uuid" },
  { table: TableName.Certificate, column: "caCertId", type: "uuid" },
];

// Step 1 of 6: the new columns, still empty. Each takes ACCESS EXCLUSIVE on one table, in a transaction of its own, and changes
// only the catalog. Every writer of that table would wait for it, so it gives up after 50 ms and tries again.
export async function up(knex: Knex): Promise<void> {
  for (const { table, column, type } of COLUMNS) {
    await alterOnline(knex, { tables: [table], statements: [`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${column}" ${type}`] });
  }
}

export async function down(knex: Knex): Promise<void> {
  for (const { table, column } of COLUMNS) {
    await alterOnline(knex, { tables: [table], statements: [`ALTER TABLE "${table}" DROP COLUMN IF EXISTS "${column}"`] });
  }
}
