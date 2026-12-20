import { type AgreeQuery, DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { seededRowsRemain } from "../agree.ts";
import { AUTHORITIES, CertificateTableName as TableName } from "../certificate-slice.ts";
import { idSql } from "../seeding.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

const seeded = (kind: string): string => `(SELECT ${idSql(kind, "g")} FROM generate_series(1, ${AUTHORITIES}) AS g)`;

/** Counts the rows that name nothing, too. */
const sameAuthority = (name: string, table: string, column: string, parent: string): AgreeQuery => ({
  name,
  sql: `SELECT count(*)::int AS n
        FROM "${table}" AS child
        LEFT JOIN "${parent}" AS parent ON parent."id" = child."${column}"
        WHERE parent."caId" IS DISTINCT FROM child."caId"`,
});

export const certificateCaVersion: Target = {
  name: "certificate-ca-version",
  migrations: "target/certificate-ca-version/migrations",
  before: "20240802000000_base",
  migration: "20240802181855_ca-cert-version",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    sameAuthority(
      "every certificate names a certificate of the authority that issued it",
      TableName.Certificate,
      "caCertId",
      TableName.CertificateAuthorityCert,
    ),
    sameAuthority(
      "every certificate of an authority names a key of that authority",
      TableName.CertificateAuthorityCert,
      "caSecretId",
      TableName.CertificateAuthoritySecret,
    ),
    {
      name: "the certificate an authority had before the migration is its first version",
      sql: `SELECT count(*)::int AS n
            FROM "${TableName.CertificateAuthorityCert}"
            WHERE "version" IS DISTINCT FROM 1 AND "id" IN ${seeded("authorityCert")}`,
    },
    {
      name: "the active certificate of an authority is its own, and an authority that had one names it",
      sql: `SELECT count(*)::int AS n
            FROM "${TableName.CertificateAuthority}" AS ca
            LEFT JOIN "${TableName.CertificateAuthorityCert}" AS active ON active."id" = ca."activeCaCertId"
            WHERE active."caId" IS DISTINCT FROM ca."id"
              AND (ca."activeCaCertId" IS NOT NULL OR ca."id" IN ${seeded("authority")})`,
    },
    seededRowsRemain(TableName.Certificate, "certificate"),
  ],
};
