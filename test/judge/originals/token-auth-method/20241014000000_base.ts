import type { Knex } from "knex";
import { dropTables, TableName, uuidPrimaryKey } from "../../../../target/tables.ts";
import { createOnUpdateTrigger } from "../../../../target/triggers.ts";

// Not upstream's: Nightferry's own base, `identity_access_tokens` as it stands just before upstream's
// `20241014084900_identity-multiple-auth-methods`.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable(TableName.Identity, (t) => {
    uuidPrimaryKey(knex, t);
    t.string("name").notNullable();
    t.string("authMethod").nullable();
  });
  await knex.schema.createTable(TableName.IdentityUaClientSecret, (t) => {
    t.string("id", 36).primary().defaultTo(knex.raw("gen_random_uuid()"));
  });
  await knex.schema.createTable(TableName.IdentityAccessToken, (t) => {
    t.string("id", 36).primary().defaultTo(knex.raw("gen_random_uuid()"));
    t.bigInteger("accessTokenTTL").notNullable().defaultTo(2592000);
    t.bigInteger("accessTokenMaxTTL").notNullable().defaultTo(2592000);
    t.bigInteger("accessTokenNumUses").notNullable().defaultTo(0);
    t.bigInteger("accessTokenNumUsesLimit").notNullable().defaultTo(0);
    t.datetime("accessTokenLastUsedAt").nullable();
    t.datetime("accessTokenLastRenewedAt").nullable();
    t.boolean("isAccessTokenRevoked").notNullable().defaultTo(false);
    t.string("identityUAClientSecretId", 36).nullable();
    t.foreign("identityUAClientSecretId").references("id").inTable(TableName.IdentityUaClientSecret).onDelete("CASCADE");
    t.uuid("identityId").notNullable();
    t.foreign("identityId").references("id").inTable(TableName.Identity).onDelete("CASCADE");
    t.timestamps(true, true, true);
    t.string("name").nullable();
  });
  await createOnUpdateTrigger(knex, TableName.IdentityAccessToken);
}

export async function down(knex: Knex): Promise<void> {
  await dropTables(knex, [TableName.IdentityAccessToken, TableName.IdentityUaClientSecret, TableName.Identity]);
}
