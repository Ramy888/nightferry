import type { Knex } from "knex";
import { down as dropCertificateTables, up as createCertificateTables } from "../../../../target/certificate-order-id/migrations/20260824000000_base.ts";
import { dropTables, TableName, uuidPrimaryKey } from "../../../../target/tables.ts";
import { createOnUpdateTrigger } from "../../../../target/triggers.ts";

// Not upstream's: Nightferry's own base, `certificates` and `certificate_requests` as they stand just before upstream's
// `20260608123213_add-certificate-requests-certificate-id-index`. Upstream's `certificate_requests` is partitioned; see README.md.
export async function up(knex: Knex): Promise<void> {
  await createCertificateTables(knex);
  await knex.schema.createTable(TableName.CertificateRequests, (t) => {
    uuidPrimaryKey(knex, t);
    t.timestamps(true, true, true);
    t.string("status").notNullable();
    t.string("projectId").notNullable();
    t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
    t.uuid("profileId").nullable();
    t.foreign("profileId").references("id").inTable(TableName.PkiCertificateProfile).onDelete("SET NULL");
    t.uuid("caId").nullable();
    t.foreign("caId").references("id").inTable(TableName.CertificateAuthority).onDelete("CASCADE");
    t.uuid("certificateId").nullable();
    t.uuid("acmeOrderId").nullable();
    t.uuid("approvalRequestId").nullable();
    t.uuid("applicationId").nullable();
    for (const column of ["csr", "errorMessage", "metadata", "pendingMessage"]) t.text(column).nullable();
    for (const column of ["commonName", "organization", "organizationalUnit", "country", "state", "locality"]) t.string(column).nullable();
    for (const column of ["keyAlgorithm", "signatureAlgorithm", "ttl", "enrollmentType"]) t.string(column).nullable();
    for (const column of ["keyUsages", "extendedKeyUsages"]) t.specificType(column, "text[]").nullable();
    for (const column of ["notBefore", "notAfter"]) t.timestamp(column, { useTz: true }).nullable();
    for (const column of ["basicConstraints", "altNames"]) t.jsonb(column).nullable();
    t.binary("encryptedPrivateKey").nullable();
  });
  await createOnUpdateTrigger(knex, TableName.CertificateRequests);
}

export async function down(knex: Knex): Promise<void> {
  await dropTables(knex, [TableName.CertificateRequests]);
  await dropCertificateTables(knex);
}
