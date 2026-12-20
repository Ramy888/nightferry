import { AUTHORITIES, AUTHORITY_ROWS, CertificateTableName as TableName, PROJECTS } from "../certificate-slice.ts";
import { fill, idSql, insertRows } from "../seeding.ts";

export const CONFIGS = 100;

// Authority number `(g - 1) % AUTHORITIES + 1` is in this project too.
const PROJECT = idSql("project", `g % ${PROJECTS} + 1`);

const TEMPLATES = insertRows(TableName.PkiCertificateTemplateV2, {
  id: idSql("policy", "g"),
  projectId: PROJECT,
  name: "'policy-' || g",
  description: "CASE WHEN g % 2 = 0 THEN 'Certificates of team ' || g END",
  subject: `'[{"type": "common_name", "allowed": ["*.example.com"]}]'::jsonb`,
  sans: `CASE WHEN g % 3 <> 0 THEN '[{"type": "dns_name", "allowed": ["*.example.com"]}]'::jsonb END`,
  keyUsages: `'{"allowed": ["digital_signature", "key_encipherment"]}'::jsonb`,
  extendedKeyUsages: `CASE WHEN g % 4 <> 0 THEN '{"allowed": ["server_auth"]}'::jsonb END`,
  algorithms: `'{"signature": ["RSA-SHA256"], "keyAlgorithm": ["RSA_2048"]}'::jsonb`,
  validity: `'{"max": "90d"}'::jsonb`,
});

const config = (kind: string, when: string): string => `CASE WHEN ${when} THEN ${idSql(kind, `g % ${CONFIGS} + 1`)} END`;

const PROFILES = insertRows(TableName.PkiCertificateProfile, {
  id: idSql("profile", "g"),
  projectId: PROJECT,
  caId: `CASE WHEN g % 10 <> 7 THEN ${idSql("authority", `(g - 1) % ${AUTHORITIES} + 1`)} END`,
  certificateTemplateId: idSql("policy", "g"),
  slug: "'profile-' || g",
  description: "CASE WHEN g % 2 = 0 THEN 'Profile of team ' || g END",
  enrollmentType: "CASE g % 10 WHEN 8 THEN 'est' WHEN 9 THEN 'acme' ELSE 'api' END",
  issuerType: "CASE WHEN g % 10 = 7 THEN 'self-signed' ELSE 'ca' END",
  apiConfigId: config("apiConfig", "g % 10 < 8"),
  estConfigId: config("estConfig", "g % 10 = 8"),
  acmeConfigId: config("acmeConfig", "g % 10 = 9"),
});

const configs = (table: string, kind: string): [sql: string, rows: number] => [insertRows(table, { id: idSql(kind, "g") }), CONFIGS];

/**
 * Fills the slice with `rows` templates and as many profiles, each with the template of its own number. Of every ten
 * profiles eight enroll over the API, one of them self-signed, one over EST and one over ACME.
 */
export const seed = (url: string, rows: number): Promise<void> =>
  fill(url, [
    ...AUTHORITY_ROWS,
    configs(TableName.PkiApiEnrollmentConfig, "apiConfig"),
    configs(TableName.PkiEstEnrollmentConfig, "estConfig"),
    configs(TableName.PkiAcmeEnrollmentConfig, "acmeConfig"),
    [TEMPLATES, rows],
    [PROFILES, rows],
  ]);
