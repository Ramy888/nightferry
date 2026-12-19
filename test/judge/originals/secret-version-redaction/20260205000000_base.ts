import type { Knex } from "knex";
import { createParents, dropTables, TableName, uuidPrimaryKey } from "../../../../target/tables.ts";
import { createOnUpdateTrigger } from "../../../../target/triggers.ts";

// Not upstream's: Nightferry's own base, `secret_versions_v2` as it stands just before upstream's
// `20260205204147_redact-secret-version-values`.
export async function up(knex: Knex): Promise<void> {
  await createParents(knex, [TableName.Users, TableName.Identity]);
  await knex.schema.createTable(TableName.SecretV2, (t) => {
    uuidPrimaryKey(knex, t);
    t.integer("version").notNullable().defaultTo(1);
    t.string("key").notNullable();
    t.binary("encryptedValue").nullable();
    t.binary("encryptedComment").nullable();
    t.boolean("skipMultilineEncoding").nullable().defaultTo(false);
    t.uuid("folderId").notNullable();
  });
  await knex.schema.createTable(TableName.SecretVersionV2, (t) => {
    uuidPrimaryKey(knex, t);
    t.integer("version").notNullable().defaultTo(1);
    t.string("type").notNullable().defaultTo("shared");
    t.string("key").notNullable();
    t.binary("encryptedValue").nullable();
    t.binary("encryptedComment").nullable();
    t.string("reminderNote").nullable();
    t.integer("reminderRepeatDays").nullable();
    t.boolean("skipMultilineEncoding").nullable().defaultTo(false);
    t.jsonb("metadata").nullable();
    t.uuid("envId").nullable();
    t.uuid("secretId").notNullable();
    t.uuid("folderId").notNullable();
    t.index("folderId");
    t.uuid("userId").nullable();
    t.timestamps(true, true, true);
    t.uuid("userActorId");
    t.foreign("userActorId").references("id").inTable(TableName.Users);
    t.uuid("identityActorId");
    t.foreign("identityActorId").references("id").inTable(TableName.Identity);
    t.string("actorType");
  });
  await createOnUpdateTrigger(knex, TableName.SecretVersionV2);
}

export async function down(knex: Knex): Promise<void> {
  await dropTables(knex, [TableName.SecretVersionV2, TableName.SecretV2, TableName.Identity, TableName.Users]);
}
