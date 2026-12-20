import type { Knex } from "knex";
import { TableName } from "../../../../target/secret-tables.ts";
import { createParents, dropTables, uuidPrimaryKey } from "../../../../target/tables.ts";
import { createOnUpdateTrigger } from "../../../../target/triggers.ts";

// Not upstream's: Nightferry's own base, `secret_folders` as it stands just before upstream's
// `20250319134021_recursive-folder-index`.
export async function up(knex: Knex): Promise<void> {
  await createParents(knex, [TableName.Environment]);
  await knex.schema.createTable(TableName.SecretFolder, (t) => {
    uuidPrimaryKey(knex, t);
    t.string("name").notNullable();
    t.integer("version").defaultTo(1);
    t.timestamps(true, true, true);
    t.uuid("envId").notNullable();
    t.foreign("envId").references("id").inTable(TableName.Environment).onDelete("CASCADE");
    t.uuid("parentId");
    t.foreign("parentId").references("id").inTable(TableName.SecretFolder).onDelete("CASCADE");
    t.boolean("isReserved").defaultTo(false);
    t.string("description");
  });
  await createOnUpdateTrigger(knex, TableName.SecretFolder);
}

export async function down(knex: Knex): Promise<void> {
  await dropTables(knex, [TableName.SecretFolder, TableName.Environment]);
}
