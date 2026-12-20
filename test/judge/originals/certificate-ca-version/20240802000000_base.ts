import type { Knex } from "knex";
import { CertificateTableName as TableName, createProjects, earlyCertificateColumns } from "../../../../target/certificate-slice.ts";
import { dropTables, uuidPrimaryKey } from "../../../../target/tables.ts";
import { createOnUpdateTrigger } from "../../../../target/triggers.ts";

const TABLES = [
  ...[TableName.Certificate, TableName.CertificateAuthorityCert, TableName.CertificateAuthoritySecret],
  TableName.CertificateAuthority,
];

/** A table of which every authority has at most one row. */
const createOnePerAuthority = (knex: Knex, table: string, encrypted: string[]): Promise<void> =>
  knex.schema.createTable(table, (t) => {
    uuidPrimaryKey(knex, t);
    t.timestamps(true, true, true);
    t.uuid("caId").notNullable().unique();
    t.foreign("caId").references("id").inTable(TableName.CertificateAuthority).onDelete("CASCADE");
    for (const column of encrypted) t.binary(column).notNullable();
  });

// Not upstream's: Nightferry's own base, the authorities, their certificates and keys, and the certificates they issued as
// they stand just before upstream's `20240802181855_ca-cert-version`.
export async function up(knex: Knex): Promise<void> {
  await createProjects(knex);
  await knex.schema.createTable(TableName.CertificateAuthority, (t) => {
    uuidPrimaryKey(knex, t);
    t.timestamps(true, true, true);
    t.uuid("parentCaId").nullable();
    t.foreign("parentCaId").references("id").inTable(TableName.CertificateAuthority).onDelete("CASCADE");
    t.string("projectId").notNullable();
    t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
    for (const column of ["type", "status", "friendlyName", "organization", "ou", "country", "province", "locality"]) {
      t.string(column).notNullable();
    }
    t.string("commonName").notNullable();
    t.string("dn").notNullable();
    t.string("serialNumber").nullable().unique();
    t.integer("maxPathLength").nullable();
    t.string("keyAlgorithm").notNullable();
    t.datetime("notBefore").nullable();
    t.datetime("notAfter").nullable();
  });
  await createOnePerAuthority(knex, TableName.CertificateAuthorityCert, ["encryptedCertificate", "encryptedCertificateChain"]);
  await createOnePerAuthority(knex, TableName.CertificateAuthoritySecret, ["encryptedPrivateKey"]);
  await knex.schema.createTable(TableName.Certificate, (t) => earlyCertificateColumns(knex, t));
  for (const table of TABLES) await createOnUpdateTrigger(knex, table);
}

export async function down(knex: Knex): Promise<void> {
  await dropTables(knex, [...TABLES, TableName.Project]);
}
