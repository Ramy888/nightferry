import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import { idOf, idSql } from "./seeding.ts";
import type { Row } from "./statements.ts";
import { createParents, TableName, uuidPrimaryKey } from "./tables.ts";

const PROJECTS = 20;
const AUTHORITIES = 40;
const TEMPLATES = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The project of authority number `n`, as `PARENT_ROWS` gives it. */
const projectOf = (n: number): string => idOf("project", (n % PROJECTS) + 1);

export async function createCertificateParents(knex: Knex): Promise<void> {
  await knex.schema.createTable(TableName.Project, (t) => {
    t.string("id", 36).primary();
  });
  await knex.schema.createTable(TableName.CertificateAuthority, (t) => {
    uuidPrimaryKey(knex, t);
    t.string("projectId", 36).notNullable();
    t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
  });
  await createParents(knex, [TableName.CertificateAuthorityCert, TableName.CertificateTemplate]);
}

/** The columns of `certificates` that both slices have, from before it got a project. */
export function certificateColumns(knex: Knex, t: Knex.CreateTableBuilder): void {
  uuidPrimaryKey(knex, t);
  t.timestamps(true, true, true);
  t.uuid("caId").nullable();
  t.foreign("caId").references("id").inTable(TableName.CertificateAuthority).onDelete("CASCADE");
  t.string("status").notNullable();
  t.string("serialNumber").notNullable().unique();
  t.string("friendlyName").notNullable();
  t.string("commonName").notNullable();
  t.timestamp("notBefore", { useTz: true }).notNullable();
  t.timestamp("notAfter", { useTz: true }).notNullable();
  t.timestamp("revokedAt", { useTz: true }).nullable();
  t.integer("revocationReason").nullable();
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

export const PARENT_ROWS: [sql: string, rows: number][] = [
  [idsOnly(TableName.Project, "project"), PROJECTS],
  [
    `INSERT INTO "${TableName.CertificateAuthority}" ("id", "projectId")
     SELECT ${idSql("authority", "g")}, ${idSql("project", `g % ${PROJECTS} + 1`)} FROM generate_series(1, $1::int) AS g`,
    AUTHORITIES,
  ],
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

/** The project of the authority that issued certificate number `g`. */
export const ISSUER_PROJECT = idSql("project", `(${authority}) % ${PROJECTS} + 1`);

export const insertCertificates = (values: Record<string, string>): string =>
  `INSERT INTO "${TableName.Certificate}" (${Object.keys(values).map((column) => `"${column}"`).join(", ")})
   SELECT ${Object.values(values).join(", ")} FROM generate_series(1, $1::int) AS g`;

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

/** What ties an issued certificate to its authority. */
export function issuer(n: number): Row {
  const number = (n % AUTHORITIES) + 1;
  return { caId: idOf("authority", number), caCertId: idOf("authorityCert", number), certificateTemplateId: idOf("template", 1) };
}

export const issuerProject = (n: number): string => projectOf((n % AUTHORITIES) + 1);

export const revocation = (): Row => ({ status: "revoked", revokedAt: new Date(), revocationReason: 0 });
