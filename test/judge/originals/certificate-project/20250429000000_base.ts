import type { Knex } from "knex";
import { certificateColumns, createCertificateParents } from "../../../../target/certificate-slice.ts";
import { dropTables, TableName } from "../../../../target/tables.ts";
import { createOnUpdateTrigger } from "../../../../target/triggers.ts";

// Not upstream's: Nightferry's own base, `certificates` as it stands just before upstream's
// `20250429203304_certificates-ca-relation-removal`.
export async function up(knex: Knex): Promise<void> {
  await createCertificateParents(knex);
  await knex.schema.createTable(TableName.Certificate, (t) => certificateColumns(knex, t));
  await createOnUpdateTrigger(knex, TableName.Certificate);
}

export async function down(knex: Knex): Promise<void> {
  await dropTables(knex, [
    TableName.Certificate,
    TableName.CertificateTemplate,
    TableName.CertificateAuthorityCert,
    TableName.CertificateAuthority,
    TableName.Project,
  ]);
}
