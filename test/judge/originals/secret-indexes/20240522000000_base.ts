import type { Knex } from "knex";
import { TableName } from "../../../../target/secret-tables.ts";
import { createParents, dropTables, uuidPrimaryKey } from "../../../../target/tables.ts";
import { createOnUpdateTrigger } from "../../../../target/triggers.ts";

// Not upstream's: Nightferry's own base, `secrets` as it stands just before upstream's
// `20240522225402_secrets-index-on-folder-id-user-id`.
export async function up(knex: Knex): Promise<void> {
  await createParents(knex, [TableName.Users, TableName.SecretFolder]);
  await knex.schema.createTable(TableName.Secret, (t) => {
    uuidPrimaryKey(knex, t);
    t.integer("version").defaultTo(1).notNullable();
    t.string("type").notNullable().defaultTo("shared");
    t.text("secretBlindIndex");
    for (const part of ["Ciphertext", "IV", "Tag"]) t.text(`secretKey${part}`).notNullable();
    for (const part of ["Ciphertext", "IV", "Tag"]) t.text(`secretValue${part}`).notNullable();
    for (const part of ["Ciphertext", "IV", "Tag"]) t.text(`secretComment${part}`);
    t.string("secretReminderNote");
    t.integer("secretReminderRepeatDays");
    t.boolean("skipMultilineEncoding").defaultTo(false);
    t.string("algorithm").notNullable().defaultTo("aes-256-gcm");
    t.string("keyEncoding").notNullable().defaultTo("utf8");
    t.jsonb("metadata");
    t.uuid("userId");
    t.foreign("userId").references("id").inTable(TableName.Users).onDelete("CASCADE");
    t.uuid("folderId").notNullable();
    t.foreign("folderId").references("id").inTable(TableName.SecretFolder).onDelete("CASCADE");
    t.index("secretBlindIndex");
    t.timestamps(true, true, true);
  });
  await createOnUpdateTrigger(knex, TableName.Secret);
}

export async function down(knex: Knex): Promise<void> {
  await dropTables(knex, [TableName.Secret, TableName.SecretFolder, TableName.Users]);
}
