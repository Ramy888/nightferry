import {
  CERTIFICATE_VALUES,
  CertificateTableName as TableName,
  insertCertificates,
  ISSUER_PROJECT,
  PARENT_ROWS,
} from "../certificate-slice.ts";
import { fill, idSql, insertRows } from "../seeding.ts";

export const APPLICATIONS = 20;

/** The usages of seeded certificate number `g`. Only imports have broken ones: half of them, one certificate in twenty. */
export const SEEDED_USAGES = `
  CASE
    WHEN g % 60 = 4 THEN ARRAY['serverAuth', NULL]::text[]
    WHEN g % 60 = 24 THEN ARRAY[NULL]::text[]
    WHEN g % 60 = 44 THEN ARRAY[NULL, 'clientAuth', NULL, 'serverAuth']::text[]
    WHEN g % 20 = 1 THEN NULL
    WHEN g % 20 = 3 THEN '{}'::text[]
    ELSE ARRAY['serverAuth']::text[]
  END`;

const unlessImported = (value: string | undefined): string => `CASE WHEN g % 10 <> 4 THEN ${value} END`;

const CERTIFICATES = insertCertificates({
  ...CERTIFICATE_VALUES,
  projectId: ISSUER_PROJECT,
  caId: unlessImported(CERTIFICATE_VALUES.caId),
  caCertId: unlessImported(CERTIFICATE_VALUES.caCertId),
  certificateTemplateId: unlessImported(CERTIFICATE_VALUES.certificateTemplateId),
  extendedKeyUsages: SEEDED_USAGES,
  keyAlgorithm: "'RSA_2048'",
  signatureAlgorithm: "'RSA-SHA256'",
  fingerprintSha256: "md5('sha256-' || g) || md5('256-' || g)",
});

/** Fills the slice with `rows` certificates. One in ten was imported: those with a number that ends in 4. */
export const seed = (url: string, rows: number): Promise<void> =>
  fill(url, [
    ...PARENT_ROWS,
    [insertRows(TableName.PkiApplication, { id: idSql("application", "g") }), APPLICATIONS],
    [CERTIFICATES, rows],
  ]);
