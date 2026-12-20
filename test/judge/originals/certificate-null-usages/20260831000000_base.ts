import type { Knex } from "knex";
import {
  down as dropCertificateTables,
  up as createCertificateTables,
} from "../../../../target/certificate-order-id/migrations/20260824000000_base.ts";
import { CertificateTableName as TableName } from "../../../../target/certificate-slice.ts";
import { createParents, dropTables } from "../../../../target/tables.ts";

// Not upstream's: Nightferry's own base, `certificates` as it stands just before upstream's
// `20260831165247_certificates-remove-null-extended-key-usages`: that of `certificate-order-id` with the order, and with the
// indexes and constraints that it leaves out.
export async function up(knex: Knex): Promise<void> {
  await createCertificateTables(knex);
  await createParents(knex, [TableName.PkiApplication, TableName.HsmConnector]);
  await knex.schema.alterTable(TableName.Certificate, (t) => {
    t.uuid("orderId").notNullable().defaultTo(knex.raw("gen_random_uuid()"));
    t.index("orderId");
    t.index("fingerprintSha256");
    t.index(["notAfter"], "idx_certificates_not_after");
    t.index(["caId"], "certificates_caid_idx", { predicate: knex.whereNotNull("caId") });
    t.foreign("applicationId").references("id").inTable(TableName.PkiApplication).onDelete("SET NULL");
    t.index(["projectId", "applicationId"]);
    t.string("keySource", 32).notNullable().defaultTo("infisical").alter();
    t.string("hsmKeyLabel", 128).nullable().alter();
    t.foreign("hsmConnectorId").references("id").inTable(TableName.HsmConnector).onDelete("RESTRICT");
    t.index(["hsmConnectorId"], "certificates_hsmconnectorid_idx", { predicate: knex.whereNotNull("hsmConnectorId") });
  });
  await knex.raw(`
    ALTER TABLE "${TableName.Certificate}" ADD CONSTRAINT "certificates_key_source_chk" CHECK (
      ("keySource" = 'infisical')
      OR
      ("keySource" = 'hsm' AND "hsmConnectorId" IS NOT NULL AND "hsmKeyLabel" IS NOT NULL)
    )
  `);
  await knex.raw(`
    CREATE INDEX "certificates_digicert_order_idx"
    ON "${TableName.Certificate}" ("caId", ("externalMetadata"->>'orderId'))
    WHERE "externalMetadata"->>'type' = 'digicert'
  `);
}

export async function down(knex: Knex): Promise<void> {
  await dropTables(knex, [TableName.Certificate, TableName.PkiApplication, TableName.HsmConnector]);
  await dropCertificateTables(knex);
}
