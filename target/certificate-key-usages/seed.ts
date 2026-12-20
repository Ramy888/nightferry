import {
  AUTHORITIES,
  AUTHORITY_ROWS,
  CERTIFICATE_VALUES,
  CertificateTableName as TableName,
  EARLY_CERTIFICATE_VALUES,
  insertCertificates,
} from "../certificate-slice.ts";
import { fill, idSql, insertRows } from "../seeding.ts";

export const COLLECTIONS = 10;
const TEMPLATES = 200;

const TEMPLATE_ROWS = insertRows(TableName.CertificateTemplate, {
  id: idSql("template", "g"),
  caId: idSql("authority", `(g - 1) % ${AUTHORITIES} + 1`),
  pkiCollectionId: `CASE WHEN g % 3 = 0 THEN ${idSql("collection", `g % ${COLLECTIONS} + 1`)} END`,
  name: "'web-' || g",
  commonName: "'.*[.]example[.]com'",
  subjectAlternativeName: "'.*[.]example[.]com'",
  ttl: "'90d'",
});

// 200 templates are five for each authority, so this one belongs to the authority that issued the certificate.
const CERTIFICATES = insertCertificates({
  ...EARLY_CERTIFICATE_VALUES,
  caCertId: CERTIFICATE_VALUES.caCertId!,
  certificateTemplateId: `CASE WHEN g % 4 <> 0 THEN ${idSql("template", `g % ${TEMPLATES} + 1`)} END`,
});

/** Fills the slice with `rows` certificates, three in four of them issued through one of 200 templates. */
export const seed = (url: string, rows: number): Promise<void> =>
  fill(url, [
    ...AUTHORITY_ROWS,
    [insertRows(TableName.CertificateAuthorityCert, { id: idSql("authorityCert", "g") }), AUTHORITIES],
    [insertRows(TableName.PkiCollection, { id: idSql("collection", "g") }), COLLECTIONS],
    [TEMPLATE_ROWS, TEMPLATES],
    [CERTIFICATES, rows],
  ]);
