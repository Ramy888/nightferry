import type { Knex } from "knex";

import { TableName } from "../../../../target/certificates/src/schema.ts";
import { createOnUpdateTrigger } from "../../../../target/triggers.ts";

// Not upstream's: Nightferry's own base. It creates the tables as they stand just before upstream's
// `20251021112356_add-certificate-auto-renewal`. `certificates` and `pki_api_enrollment_configs` are complete;
// the parent tables hold only the columns this slice and its foreign keys use.
const CertificateAuthorityCert = "certificate_authority_certs";
const CertificateTemplate = "certificate_templates";
const PkiSubscriber = "pki_subscribers";

const uuidPrimaryKey = (knex: Knex, t: Knex.CreateTableBuilder) =>
  t.uuid("id").primary().defaultTo(knex.raw("gen_random_uuid()"));

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable(TableName.Project, (t) => {
    t.string("id").primary();
  });

  await knex.schema.createTable(TableName.CertificateAuthority, (t) => {
    uuidPrimaryKey(knex, t);
    t.string("projectId").notNullable();
    t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
    t.string("status").notNullable();
    t.string("name").notNullable();
  });

  for (const table of [CertificateAuthorityCert, CertificateTemplate, PkiSubscriber]) {
    // eslint-disable-next-line no-await-in-loop -- tables are created one after another, in order
    await knex.schema.createTable(table, (t) => {
      uuidPrimaryKey(knex, t);
    });
  }

  await knex.schema.createTable(TableName.PkiApiEnrollmentConfig, (t) => {
    uuidPrimaryKey(knex, t);
    t.boolean("autoRenew").defaultTo(false);
    t.integer("autoRenewDays").nullable();
    t.timestamps(true, true, true);
  });
  await createOnUpdateTrigger(knex, TableName.PkiApiEnrollmentConfig);

  await knex.schema.createTable(TableName.PkiCertificateProfile, (t) => {
    uuidPrimaryKey(knex, t);
    t.string("projectId").notNullable();
    t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
    t.uuid("caId").nullable();
    t.foreign("caId").references("id").inTable(TableName.CertificateAuthority);
    t.uuid("certificateTemplateId").nullable();
    t.foreign("certificateTemplateId").references("id").inTable(CertificateTemplate);
    t.string("slug").notNullable();
    t.string("description").nullable();
    t.string("enrollmentType").notNullable();
    t.uuid("estConfigId").nullable();
    t.uuid("apiConfigId").nullable();
    t.foreign("apiConfigId").references("id").inTable(TableName.PkiApiEnrollmentConfig);
    t.timestamps(true, true, true);
  });

  await knex.schema.createTable(TableName.Certificate, (t) => {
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
    t.foreign("caCertId").references("id").inTable(CertificateAuthorityCert);
    t.uuid("certificateTemplateId").nullable();
    t.foreign("certificateTemplateId").references("id").inTable(CertificateTemplate).onDelete("SET NULL");
    t.specificType("keyUsages", "text[]").nullable();
    t.specificType("extendedKeyUsages", "text[]").nullable();
    t.string("projectId").notNullable();
    t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
    t.uuid("pkiSubscriberId").nullable();
    t.foreign("pkiSubscriberId").references("id").inTable(PkiSubscriber).onDelete("SET NULL");
    t.uuid("profileId").nullable();
    t.foreign("profileId").references("id").inTable(TableName.PkiCertificateProfile).onDelete("SET NULL");
    t.index("profileId");
  });
  await createOnUpdateTrigger(knex, TableName.Certificate);
}

export async function down(knex: Knex): Promise<void> {
  for (const table of [
    TableName.Certificate,
    TableName.PkiCertificateProfile,
    TableName.PkiApiEnrollmentConfig,
    PkiSubscriber,
    CertificateTemplate,
    CertificateAuthorityCert,
    TableName.CertificateAuthority,
    TableName.Project
  ]) {
    // eslint-disable-next-line no-await-in-loop -- tables are dropped one after another, in reverse order
    await knex.schema.dropTableIfExists(table);
  }
}
