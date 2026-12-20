import {
  AUTHORITIES,
  CertificateTableName as TableName,
  EARLY_CERTIFICATE_VALUES,
  insertCertificates,
  PROJECT_ROWS,
  PROJECTS,
} from "../certificate-slice.ts";
import { fill, idSql, insertRows } from "../seeding.ts";

/**
 * Before the migration an authority takes one certificate and one key, so every such write needs an authority of its own.
 * A writer sends at most 200 a second: these last for more than four minutes.
 */
export const WAITING = 50_000;

const authorities = (kind: string, values: Record<string, string>): string =>
  insertRows(TableName.CertificateAuthority, {
    id: idSql(kind, "g"),
    projectId: idSql("project", `g % ${PROJECTS} + 1`),
    friendlyName: `'${kind} ' || g`,
    organization: "'Example Inc'",
    ou: "'Platform'",
    country: "'US'",
    province: "'California'",
    locality: "'San Francisco'",
    commonName: `'${kind} ' || g`,
    dn: `'CN=${kind} ' || g || ', O=Example Inc, OU=Platform, C=US, ST=California, L=San Francisco'`,
    keyAlgorithm: "'RSA_2048'",
    ...values,
  });

// The parent has the same project: 20 projects take turns.
const ACTIVE = authorities("authority", {
  type: `CASE WHEN g > ${PROJECTS} THEN 'intermediate' ELSE 'root' END`,
  parentCaId: `CASE WHEN g > ${PROJECTS} THEN ${idSql("authority", `g - ${PROJECTS}`)} END`,
  status: "'active'",
  serialNumber: "md5('authority-' || g)",
  maxPathLength: "-1",
  notBefore: "now() - INTERVAL '1 year'",
  notAfter: "now() + INTERVAL '9 years'",
});

const withoutCertificate = (kind: string): string => authorities(kind, { type: "'intermediate'", status: "'pending-certificate'" });

const secrets = (kind: string, authority: string): string =>
  insertRows(TableName.CertificateAuthoritySecret, {
    id: idSql(kind, "g"),
    caId: idSql(authority, "g"),
    encryptedPrivateKey: `sha256(('${kind}-' || g)::bytea)`,
  });

const AUTHORITY_CERTS = insertRows(TableName.CertificateAuthorityCert, {
  id: idSql("authorityCert", "g"),
  caId: idSql("authority", "g"),
  encryptedCertificate: "sha256(('certificate-' || g)::bytea)",
  encryptedCertificateChain: "sha256(('chain-' || g)::bytea)",
});

/**
 * Fills the slice with `rows` certificates, issued by 40 authorities. Besides these there are authorities that wait for their
 * certificate, and others that wait for their key as well.
 */
export const seed = (url: string, rows: number): Promise<void> =>
  fill(url, [
    PROJECT_ROWS,
    [ACTIVE, AUTHORITIES],
    [withoutCertificate("pendingAuthority"), WAITING],
    [withoutCertificate("newAuthority"), WAITING],
    [secrets("authoritySecret", "authority"), AUTHORITIES],
    [secrets("pendingSecret", "pendingAuthority"), WAITING],
    [AUTHORITY_CERTS, AUTHORITIES],
    [insertCertificates(EARLY_CERTIFICATE_VALUES), rows],
  ]);
