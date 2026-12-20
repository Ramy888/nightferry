import type { Knex } from "knex";
import { CertificateTableName as TableName, createAuthorityParents } from "../../../../target/certificate-slice.ts";
import { createParents, dropTables, uuidPrimaryKey } from "../../../../target/tables.ts";
import { createOnUpdateTrigger } from "../../../../target/triggers.ts";

const CONFIGS = [TableName.PkiEstEnrollmentConfig, TableName.PkiApiEnrollmentConfig, TableName.PkiAcmeEnrollmentConfig];

// Not upstream's: Nightferry's own base, the templates and the profiles as they stand just before upstream's
// `20260112182952_rename-certificate-template-to-certificate-policy`.
export async function up(knex: Knex): Promise<void> {
  await createAuthorityParents(knex);
  await createParents(knex, CONFIGS);
  await knex.schema.createTable(TableName.PkiCertificateTemplateV2, (t) => {
    uuidPrimaryKey(knex, t);
    t.string("projectId").notNullable();
    t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
    t.string("name").notNullable();
    t.string("description");
    for (const column of ["subject", "sans", "keyUsages", "extendedKeyUsages", "algorithms", "validity"]) t.jsonb(column);
    t.timestamps(true, true, true);
    t.unique(["name", "projectId"]);
  });
  await createOnUpdateTrigger(knex, TableName.PkiCertificateTemplateV2);

  await knex.schema.createTable(TableName.PkiCertificateProfile, (t) => {
    uuidPrimaryKey(knex, t);
    t.string("projectId").notNullable();
    t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
    t.uuid("caId").nullable();
    t.foreign("caId").references("id").inTable(TableName.CertificateAuthority);
    t.uuid("certificateTemplateId").notNullable();
    t.foreign("certificateTemplateId").references("id").inTable(TableName.PkiCertificateTemplateV2);
    t.string("slug").notNullable();
    t.string("description");
    t.string("enrollmentType").notNullable().checkIn(["api", "est", "acme"], "pki_certificate_profiles_enrollment_type_check");
    t.uuid("estConfigId");
    t.foreign("estConfigId").references("id").inTable(TableName.PkiEstEnrollmentConfig).onDelete("SET NULL");
    t.uuid("apiConfigId");
    t.foreign("apiConfigId").references("id").inTable(TableName.PkiApiEnrollmentConfig).onDelete("SET NULL");
    t.timestamps(true, true, true);
    t.unique(["slug", "projectId"]);
    t.uuid("acmeConfigId");
    t.foreign("acmeConfigId").references("id").inTable(TableName.PkiAcmeEnrollmentConfig).onDelete("SET NULL");
    t.index("acmeConfigId");
    t.string("issuerType").notNullable().defaultTo("ca");
    t.text("externalConfigs").nullable();
  });
  await createOnUpdateTrigger(knex, TableName.PkiCertificateProfile);
}

export async function down(knex: Knex): Promise<void> {
  await dropTables(knex, [
    ...[TableName.PkiCertificateProfile, TableName.PkiCertificateTemplateV2, ...CONFIGS],
    ...[TableName.CertificateAuthority, TableName.Project],
  ]);
}
