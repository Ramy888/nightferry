import { type AgreeQuery, DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { seededRowsRemain } from "../agree.ts";
import { TableName } from "../tables.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

/** Only for the rows from before the migration: what the running release adds later has no usages, also with upstream's version. */
const usagesFilled = (table: string, column: string, prefix: string): AgreeQuery => ({
  name: `every row from before the migration in ${table} has the usages that it was issued with`,
  sql: `SELECT count(*)::int AS n
        FROM "${table}"
        WHERE "${column}" LIKE '${prefix}%'
          AND ("keyUsages" IS DISTINCT FROM ARRAY['digitalSignature', 'keyEncipherment']::text[]
               OR "extendedKeyUsages" IS DISTINCT FROM '{}'::text[])`,
});

export const certificateKeyUsages: Target = {
  name: "certificate-key-usages",
  migrations: "target/certificate-key-usages/migrations",
  before: "20240910000000_base",
  migration: "20240910070128_add-pki-key-usages",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    usagesFilled(TableName.CertificateTemplate, "name", "web-"),
    usagesFilled(TableName.Certificate, "commonName", "api-"),
    seededRowsRemain(TableName.Certificate, "certificate"),
  ],
};
