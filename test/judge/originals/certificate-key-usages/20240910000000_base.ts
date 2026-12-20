import type { Knex } from "knex";
import { CertificateTableName as TableName, createAuthorityParents, earlyCertificateColumns } from "../../../../target/certificate-slice.ts";
import { createParents, dropTables, uuidPrimaryKey } from "../../../../target/tables.ts";
import { createOnUpdateTrigger } from "../../../../target/triggers.ts";

// Not upstream's: Nightferry's own base, `certificate_templates` and `certificates` as they stand just before upstream's
// `20240910070128_add-pki-key-usages`.
export async function up(knex: Knex): Promise<void> {
  await createAuthorityParents(knex);
  await createParents(knex, [TableName.CertificateAuthorityCert, TableName.PkiCollection]);
  await knex.schema.createTable(TableName.CertificateTemplate, (t) => {
    uuidPrimaryKey(knex, t);
    t.uuid("caId").notNullable();
    t.foreign("caId").references("id").inTable(TableName.CertificateAuthority).onDelete("CASCADE");
    t.uuid("pkiCollectionId");
    t.foreign("pkiCollectionId").references("id").inTable(TableName.PkiCollection).onDelete("SET NULL");
    for (const column of ["name", "commonName", "subjectAlternativeName", "ttl"]) t.string(column).notNullable();
    t.timestamps(true, true, true);
  });
  await createOnUpdateTrigger(knex, TableName.CertificateTemplate);
  await knex.schema.createTable(TableName.Certificate, (t) => {
    earlyCertificateColumns(knex, t);
    t.uuid("caCertId").notNullable();
    t.foreign("caCertId").references("id").inTable(TableName.CertificateAuthorityCert);
    t.uuid("certificateTemplateId");
    t.foreign("certificateTemplateId").references("id").inTable(TableName.CertificateTemplate).onDelete("SET NULL");
  });
  await createOnUpdateTrigger(knex, TableName.Certificate);
}

export async function down(knex: Knex): Promise<void> {
  await dropTables(knex, [
    ...[TableName.Certificate, TableName.CertificateTemplate, TableName.PkiCollection, TableName.CertificateAuthorityCert],
    ...[TableName.CertificateAuthority, TableName.Project],
  ]);
}
