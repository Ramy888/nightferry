import type { Knex } from "knex";
import { CertificateTableName as TableName } from "../../certificate-slice.ts";
import { alterOnline, hasConstraint, rejectRows } from "../online.ts";

export const config = { transaction: false };

const foreignKey = (table: string, column: string, parent: string, onDelete = "") => ({
  table,
  column,
  parent,
  onDelete,
  name: `${table}_${column}_foreign`.toLowerCase(),
});

const FOREIGN_KEYS = [
  foreignKey(TableName.CertificateAuthorityCert, "caSecretId", TableName.CertificateAuthoritySecret, " ON DELETE CASCADE"),
  foreignKey(TableName.Certificate, "caCertId", TableName.CertificateAuthorityCert),
  foreignKey(TableName.CertificateAuthority, "activeCaCertId", TableName.CertificateAuthorityCert),
];

// Step 6 of 6: the foreign keys. ADD CONSTRAINT takes SHARE ROW EXCLUSIVE on both tables, so the writers of both wait, but NOT
// VALID reads no rows. VALIDATE reads them all, under SHARE UPDATE EXCLUSIVE on one table and ROW SHARE on the other, which no
// writer waits for.
export async function up(knex: Knex): Promise<void> {
  for (const { table, column, parent, onDelete, name } of FOREIGN_KEYS) {
    await rejectRows(
      knex,
      `"${column}" of ${table} names a row that ${parent} does not have`,
      `SELECT count(*) AS n FROM "${table}" child LEFT JOIN "${parent}" parent ON parent."id" = child."${column}"
       WHERE child."${column}" IS NOT NULL AND parent."id" IS NULL`,
    );
    if (!(await hasConstraint(knex, table, name))) {
      await alterOnline(knex, {
        tables: [table, parent],
        statements: [
          `ALTER TABLE "${table}" ADD CONSTRAINT "${name}" FOREIGN KEY ("${column}") REFERENCES "${parent}" ("id")${onDelete} NOT VALID`,
        ],
      });
    }
    await alterOnline(knex, { tables: [table], statements: [`ALTER TABLE "${table}" VALIDATE CONSTRAINT "${name}"`] });
  }
}

export async function down(knex: Knex): Promise<void> {
  for (const { table, parent, name } of FOREIGN_KEYS) {
    await alterOnline(knex, { tables: [table, parent], statements: [`ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "${name}"`] });
  }
}
