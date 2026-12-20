import type { Knex } from "knex";
import { TableName } from "../../../../target/secret-tables.ts";
import { createParents, dropTables, uuidPrimaryKey } from "../../../../target/tables.ts";

const OWNERS = [TableName.Organization, TableName.Users, TableName.Identity, TableName.SecretV2, TableName.DynamicSecret];

// Not upstream's: Nightferry's own base, `resource_metadata` as it stands just before upstream's
// `20260227211617_add-certificate-to-resource-metadata`. Upstream's `certificate_requests` is partitioned; see README.md.
export async function up(knex: Knex): Promise<void> {
  await createParents(knex, OWNERS);
  await knex.schema.createTable(TableName.Certificate, (t) => {
    uuidPrimaryKey(knex, t);
    t.string("status").notNullable();
    t.datetime("revokedAt").nullable();
    t.integer("revocationReason").nullable();
  });
  await knex.schema.createTable(TableName.CertificateRequests, (t) => {
    t.uuid("id").defaultTo(knex.raw("gen_random_uuid()"));
    t.datetime("createdAt").notNullable().defaultTo(knex.fn.now());
    t.primary(["id", "createdAt"]);
  });
  await knex.schema.createTable(TableName.ResourceMetadata, (t) => {
    uuidPrimaryKey(knex, t);
    t.string("key").notNullable();
    t.string("value", 1020).nullable();
    t.uuid("orgId").notNullable();
    t.foreign("orgId").references("id").inTable(TableName.Organization).onDelete("CASCADE");
    t.uuid("userId");
    t.foreign("userId").references("id").inTable(TableName.Users).onDelete("CASCADE");
    t.uuid("identityId");
    t.foreign("identityId").references("id").inTable(TableName.Identity).onDelete("CASCADE");
    t.uuid("secretId");
    t.foreign("secretId").references("id").inTable(TableName.SecretV2).onDelete("CASCADE");
    t.timestamps(true, true, true);
    t.uuid("dynamicSecretId");
    t.foreign("dynamicSecretId").references("id").inTable(TableName.DynamicSecret).onDelete("CASCADE");
    t.binary("encryptedValue").nullable();
    t.check(
      `(value IS NOT NULL AND "encryptedValue" IS NULL) OR (value IS NULL AND "encryptedValue" IS NOT NULL)`,
      [],
      "chk_value_or_encrypted_value",
    );
  });
}

export async function down(knex: Knex): Promise<void> {
  await dropTables(knex, [TableName.ResourceMetadata, TableName.CertificateRequests, TableName.Certificate, ...OWNERS]);
}
