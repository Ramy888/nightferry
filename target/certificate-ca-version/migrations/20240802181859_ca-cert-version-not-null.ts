import type { Knex } from "knex";
import { CertificateTableName as TableName } from "../../certificate-slice.ts";
import { alterOnline, rejectRows } from "../online.ts";

export const config = { transaction: false };

// Not `activeCaCertId`: an authority that waits for its certificate has none, and upstream leaves it nullable.
const REQUIRED = [
  { table: TableName.CertificateAuthorityCert, column: "version" },
  { table: TableName.CertificateAuthorityCert, column: "caSecretId" },
  { table: TableName.Certificate, column: "caCertId" },
];

// Step 5 of 6: the filled columns become required. The table is read by VALIDATE, under SHARE UPDATE EXCLUSIVE, which lets
// import-authority-certificate, issue-certificate and revoke-certificate go on. The statements around it take ACCESS EXCLUSIVE
// but read no rows: the check that was validated proves to SET NOT NULL that there is no null.
export async function up(knex: Knex): Promise<void> {
  for (const { table, column } of REQUIRED) {
    await rejectRows(knex, `"${column}" of ${table} is still empty`, `SELECT count(*) AS n FROM "${table}" WHERE "${column}" IS NULL`);
    const check = `ca_version_${column}_filled`;
    const tables = [table];
    await alterOnline(knex, {
      tables,
      statements: [
        `ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "${check}"`,
        `ALTER TABLE "${table}" ADD CONSTRAINT "${check}" CHECK ("${column}" IS NOT NULL) NOT VALID`,
      ],
    });
    await alterOnline(knex, { tables, statements: [`ALTER TABLE "${table}" VALIDATE CONSTRAINT "${check}"`] });
    await alterOnline(knex, {
      tables,
      statements: [
        `ALTER TABLE "${table}" ALTER COLUMN "${column}" SET NOT NULL`,
        `ALTER TABLE "${table}" DROP CONSTRAINT "${check}"`,
      ],
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  for (const { table, column } of REQUIRED) {
    await alterOnline(knex, { tables: [table], statements: [`ALTER TABLE "${table}" ALTER COLUMN "${column}" DROP NOT NULL`] });
  }
}
