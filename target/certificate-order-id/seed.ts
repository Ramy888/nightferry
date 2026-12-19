import { CERTIFICATE_VALUES, insertCertificates, ISSUER_PROJECT, PARENT_ROWS } from "../certificate-slice.ts";
import { fill, idSql } from "../seeding.ts";

const certificate = (expression: string): string => idSql("certificate", expression);

const CERTIFICATES = insertCertificates({
  ...CERTIFICATE_VALUES,
  projectId: ISSUER_PROJECT,
  keyAlgorithm: "'RSA_2048'",
  signatureAlgorithm: "'RSA_2048'",
  fingerprintSha256: "md5('sha256-' || g) || md5('256-' || g)",
  renewedFromCertificateId: `CASE WHEN g % 10 IN (2, 3, 5) THEN ${certificate("g - 1")} WHEN g % 10 = 6 THEN ${certificate("g - 2")} END`,
});

// Upstream overwrites this column at every renewal, so it names the latest one.
const RENEWED_BY = `
  UPDATE "certificates" AS original SET "renewedByCertificateId" = renewed."id"
  FROM generate_series(1, $1::int) AS g
  JOIN "certificates" AS renewed ON renewed."id" = ${certificate("g")}
  WHERE g % 10 IN (2, 3, 6) AND original."id" = renewed."renewedFromCertificateId"`;

/**
 * Fills the slice with `rows` certificates. In every ten, the first three are one chain of renewals, the fifth and sixth
 * were both renewed from the fourth, and the rest were never renewed.
 */
export const seed = (url: string, rows: number): Promise<void> => fill(url, [...PARENT_ROWS, [CERTIFICATES, rows], [RENEWED_BY, rows]]);
