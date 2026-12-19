import type { Knex } from "knex";
import { certificateColumns, createCertificateParents } from "../../../../target/certificate-slice.ts";
import { createParents, dropTables, TableName } from "../../../../target/tables.ts";
import { createOnUpdateTrigger } from "../../../../target/triggers.ts";

// Not upstream's: Nightferry's own base, `certificates` as it stands just before upstream's
// `20260824173418_add-certificate-order-id`.
export async function up(knex: Knex): Promise<void> {
  await createCertificateParents(knex);
  await createParents(knex, [TableName.PkiSubscriber, TableName.PkiCertificateProfile]);
  await knex.schema.createTable(TableName.Certificate, (t) => {
    certificateColumns(knex, t);
    t.string("projectId").notNullable();
    t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
    t.uuid("pkiSubscriberId").nullable();
    t.foreign("pkiSubscriberId").references("id").inTable(TableName.PkiSubscriber).onDelete("SET NULL");
    t.uuid("profileId").nullable();
    t.foreign("profileId").references("id").inTable(TableName.PkiCertificateProfile).onDelete("SET NULL");
    t.index("profileId");
    t.integer("renewBeforeDays").nullable();
    t.uuid("renewedFromCertificateId").nullable();
    t.uuid("renewedByCertificateId").nullable();
    t.text("renewalError").nullable();
    t.string("keyAlgorithm").nullable();
    t.string("signatureAlgorithm").nullable();
    t.foreign("renewedFromCertificateId").references("id").inTable(TableName.Certificate).onDelete("SET NULL");
    t.foreign("renewedByCertificateId").references("id").inTable(TableName.Certificate).onDelete("SET NULL");
    t.index("renewedFromCertificateId");
    t.index("renewedByCertificateId");
    t.index("renewBeforeDays");
    // From here on only the schema file is known, not the migrations that added the columns.
    t.string("subjectOrganization").nullable();
    t.string("subjectOrganizationalUnit").nullable();
    t.string("subjectCountry").nullable();
    t.string("subjectState").nullable();
    t.string("subjectLocality").nullable();
    t.string("fingerprintSha256").nullable();
    t.string("fingerprintSha1").nullable();
    t.boolean("isCA").nullable();
    t.integer("pathLength").nullable();
    t.string("source").nullable();
    t.jsonb("discoveryMetadata").nullable();
    t.jsonb("externalMetadata").nullable();
    t.uuid("applicationId").nullable();
    t.string("keySource").notNullable().defaultTo("infisical");
    t.uuid("hsmConnectorId").nullable();
    t.string("hsmKeyLabel").nullable();
    t.binary("hsmPublicKeySpki").nullable();
    t.string("subjectDomainComponents").nullable();
  });
  await createOnUpdateTrigger(knex, TableName.Certificate);
}

export async function down(knex: Knex): Promise<void> {
  await dropTables(knex, [
    TableName.Certificate,
    TableName.PkiCertificateProfile,
    TableName.PkiSubscriber,
    TableName.CertificateTemplate,
    TableName.CertificateAuthorityCert,
    TableName.CertificateAuthority,
    TableName.Project,
  ]);
}
