import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import { idOf, idSql, insertRows } from "./seeding.ts";
import type { Row } from "./statements.ts";
import { createParents, TableName, uuidPrimaryKey } from "./tables.ts";

/** `TableName` with the tables that only slices of the certificate manager have. */
export const CertificateTableName = {
  ...TableName,
  CertificateAuthoritySecret: "certificate_authority_secret",
  CertificateCleanupConfig: "certificate_cleanup_configs",
  HsmConnector: "hsm_connectors",
  PkiAcmeEnrollmentConfig: "pki_acme_enrollment_configs",
  PkiApiEnrollmentConfig: "pki_api_enrollment_configs",
  PkiApplication: "pki_applications",
  PkiCertificatePolicy: "pki_certificate_policies",
  PkiCertificateTemplateV2: "pki_certificate_templates_v2",
  PkiCollection: "pki_collections",
  PkiEstEnrollmentConfig: "pki_est_enrollment_configs",
} as const;

export const PROJECTS = 20;
export const AUTHORITIES = 40;
const TEMPLATES = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The project of authority number `n`, as `PARENT_ROWS` gives it. */
const projectOf = (n: number): string => idOf("project", (n % PROJECTS) + 1);

export async function createProjects(knex: Knex): Promise<void> {
  await knex.schema.createTable(TableName.Project, (t) => {
    t.string("id", 36).primary();
  });
}

export async function createAuthorityParents(knex: Knex): Promise<void> {
  await createProjects(knex);
  await knex.schema.createTable(TableName.CertificateAuthority, (t) => {
    uuidPrimaryKey(knex, t);
    t.string("projectId", 36).notNullable();
    t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
  });
}

export async function createCertificateParents(knex: Knex): Promise<void> {
  await createAuthorityParents(knex);
  await createParents(knex, [TableName.CertificateAuthorityCert, TableName.CertificateTemplate]);
}

/** The columns `certificates` was created with. Returns `caId`, which was required until April 2025. */
function firstCertificateColumns(knex: Knex, t: Knex.CreateTableBuilder): Knex.ColumnBuilder {
  uuidPrimaryKey(knex, t);
  t.timestamps(true, true, true);
  const caId = t.uuid("caId");
  t.foreign("caId").references("id").inTable(TableName.CertificateAuthority).onDelete("CASCADE");
  t.string("status").notNullable();
  t.string("serialNumber").notNullable().unique();
  t.string("friendlyName").notNullable();
  t.string("commonName").notNullable();
  t.timestamp("notBefore", { useTz: true }).notNullable();
  t.timestamp("notAfter", { useTz: true }).notNullable();
  t.timestamp("revokedAt", { useTz: true }).nullable();
  t.integer("revocationReason").nullable();
  return caId;
}

/** The columns of `certificates` in the summer of 2024. */
export function earlyCertificateColumns(knex: Knex, t: Knex.CreateTableBuilder): void {
  firstCertificateColumns(knex, t).notNullable();
  t.string("altNames").defaultTo("");
}

/** The columns of `certificates` that the later slices have, from before it got a project. */
export function certificateColumns(knex: Knex, t: Knex.CreateTableBuilder): void {
  firstCertificateColumns(knex, t).nullable();
  t.string("altNames", 4096).nullable();
  t.uuid("caCertId").nullable();
  t.foreign("caCertId").references("id").inTable(TableName.CertificateAuthorityCert);
  t.uuid("certificateTemplateId").nullable();
  t.foreign("certificateTemplateId").references("id").inTable(TableName.CertificateTemplate).onDelete("SET NULL");
  t.specificType("keyUsages", "text[]").nullable();
  t.specificType("extendedKeyUsages", "text[]").nullable();
}

const idsOnly = (table: string, kind: string): string =>
  `INSERT INTO "${table}" ("id") SELECT ${idSql(kind, "g")} FROM generate_series(1, $1::int) AS g`;

export const PROJECT_ROWS: [sql: string, rows: number] = [idsOnly(TableName.Project, "project"), PROJECTS];

export const AUTHORITY_ROWS: [sql: string, rows: number][] = [
  PROJECT_ROWS,
  [
    `INSERT INTO "${TableName.CertificateAuthority}" ("id", "projectId")
     SELECT ${idSql("authority", "g")}, ${idSql("project", `g % ${PROJECTS} + 1`)} FROM generate_series(1, $1::int) AS g`,
    AUTHORITIES,
  ],
];

export const PARENT_ROWS: [sql: string, rows: number][] = [
  ...AUTHORITY_ROWS,
  [idsOnly(TableName.CertificateAuthorityCert, "authorityCert"), AUTHORITIES],
  [idsOnly(TableName.CertificateTemplate, "template"), TEMPLATES],
];

const authority = `g % ${AUTHORITIES} + 1`;

/** The SQL that fills each shared column of certificate number `g`; a target adds its own. */
export const CERTIFICATE_VALUES: Record<string, string> = {
  id: idSql("certificate", "g"),
  createdAt: `TIMESTAMPTZ '2026-01-01' + g * INTERVAL '1 second'`,
  caId: idSql("authority", authority),
  caCertId: idSql("authorityCert", authority),
  certificateTemplateId: idSql("template", `g % ${TEMPLATES} + 1`),
  status: "CASE WHEN g % 50 = 0 THEN 'revoked' ELSE 'active' END",
  revokedAt: "CASE WHEN g % 50 = 0 THEN now() END",
  revocationReason: "CASE WHEN g % 50 = 0 THEN g % 5 END",
  serialNumber: "md5('serial-' || g)",
  friendlyName: "'api-' || g || '.example.com'",
  commonName: "'api-' || g || '.example.com'",
  altNames: "CASE WHEN g % 3 <> 0 THEN 'www.api-' || g || '.example.com' END",
  notBefore: "now() - g % 300 * INTERVAL '1 day'",
  notAfter: "now() + (397 - g % 300) * INTERVAL '1 day'",
  keyUsages: "ARRAY['digitalSignature', 'keyEncipherment']",
  extendedKeyUsages: "ARRAY['serverAuth']",
};

/** `row` less the columns a release does not have yet. */
export const without = <T>(row: Record<string, T>, ...columns: string[]): Record<string, T> =>
  Object.fromEntries(Object.entries(row).filter(([column]) => !columns.includes(column)));

/** The same for the columns of `earlyCertificateColumns`, where no alternative name was stored as an empty text. */
export const EARLY_CERTIFICATE_VALUES: Record<string, string> = {
  ...without(CERTIFICATE_VALUES, "caCertId", "certificateTemplateId", "keyUsages", "extendedKeyUsages"),
  altNames: `COALESCE(${CERTIFICATE_VALUES.altNames}, '')`,
};

/** The project of the authority that issued certificate number `g`. */
export const ISSUER_PROJECT = idSql("project", `(${authority}) % ${PROJECTS} + 1`);

export const insertCertificates = (values: Record<string, string>): string => insertRows(TableName.Certificate, values);

/** What any certificate is created with, whether it is issued here or imported. */
export function newCertificate(n: number): Row {
  const commonName = `issued-${n}.example.com`;
  const notBefore = new Date();
  return {
    status: "active",
    friendlyName: commonName,
    commonName,
    altNames: `www.${commonName}`,
    serialNumber: randomUUID().replaceAll("-", ""),
    notBefore,
    notAfter: new Date(notBefore.getTime() + 397 * DAY_MS),
    keyUsages: ["digitalSignature", "keyEncipherment"],
    extendedKeyUsages: ["serverAuth"],
  };
}

/** The same before key usages were stored. */
export const newEarlyCertificate = (n: number): Row => without(newCertificate(n), "keyUsages", "extendedKeyUsages");

/** What ties an issued certificate to its authority. */
export function issuer(n: number): Row {
  const number = (n % AUTHORITIES) + 1;
  return { caId: idOf("authority", number), caCertId: idOf("authorityCert", number), certificateTemplateId: idOf("template", 1) };
}

export const issuerProject = (n: number): string => projectOf((n % AUTHORITIES) + 1);

/** What an import stores in 2026, with the fields that upstream's `extractCertificateFields` reads from the certificate. */
export const importedCertificate = (n: number): Row => ({
  ...newCertificate(n),
  projectId: issuerProject(n),
  subjectOrganization: "Example Inc",
  subjectOrganizationalUnit: null,
  subjectCountry: "US",
  subjectState: null,
  subjectLocality: null,
  fingerprintSha256: idOf("sha256", n),
  fingerprintSha1: idOf("sha1", n),
  isCA: false,
  pathLength: null,
});

export const revocation = (): Row => ({ status: "revoked", revokedAt: new Date(), revocationReason: 0 });
