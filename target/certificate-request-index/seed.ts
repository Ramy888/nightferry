import { CERTIFICATE_VALUES, insertCertificates, ISSUER_PROJECT, PARENT_ROWS } from "../certificate-slice.ts";
import { fill, idSql, insertRows } from "../seeding.ts";
import { TableName } from "../tables.ts";

export const PROFILES = 10;
const APPLICATIONS = 50;

const { caId, createdAt, commonName, keyUsages, extendedKeyUsages } = CERTIFICATE_VALUES;

const REQUESTS = insertRows(TableName.CertificateRequests, {
  id: idSql("certificateRequest", "g"),
  projectId: ISSUER_PROJECT,
  caId: caId!,
  createdAt: createdAt!,
  commonName: commonName!,
  keyUsages: keyUsages!,
  extendedKeyUsages: extendedKeyUsages!,
  status: "CASE g % 10 WHEN 8 THEN 'pending' WHEN 9 THEN 'failed' ELSE 'issued' END",
  certificateId: `CASE WHEN g % 10 < 8 THEN ${idSql("certificate", "g")} END`,
  profileId: `CASE WHEN g % 4 <> 0 THEN ${idSql("profile", `g % ${PROFILES} + 1`)} END`,
  applicationId: `CASE WHEN g % 5 = 0 THEN ${idSql("application", `g % ${APPLICATIONS} + 1`)} END`,
});

/** Fills the slice with `rows` certificates and as many requests: of every ten, eight were issued, one is pending and one failed. */
export const seed = (url: string, rows: number): Promise<void> =>
  fill(url, [
    ...PARENT_ROWS,
    [insertRows(TableName.PkiCertificateProfile, { id: idSql("profile", "g") }), PROFILES],
    [insertCertificates({ ...CERTIFICATE_VALUES, projectId: ISSUER_PROJECT }), rows],
    [REQUESTS, rows],
  ]);
