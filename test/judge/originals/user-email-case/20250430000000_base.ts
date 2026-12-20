import type { Knex } from "knex";
import { dropTables, TableName, uuidPrimaryKey } from "../../../../target/tables.ts";
import { createOnUpdateTrigger } from "../../../../target/triggers.ts";

// Not upstream's: Nightferry's own base, `users` as it stands just before upstream's `20250430174352_email-case-change`.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable(TableName.Users, (t) => {
    uuidPrimaryKey(knex, t);
    t.string("email").nullable();
    t.specificType("authMethods", "text[]");
    t.boolean("superAdmin").defaultTo(false);
    t.string("firstName");
    t.string("lastName");
    t.boolean("isAccepted").defaultTo(false);
    t.boolean("isMfaEnabled").defaultTo(false);
    t.specificType("mfaMethods", "text[]");
    t.jsonb("devices");
    t.timestamps(true, true, true);
    t.boolean("isGhost").defaultTo(false).notNullable();
    t.string("username").notNullable().unique();
    t.boolean("isEmailVerified").defaultTo(false);
    t.integer("consecutiveFailedMfaAttempts").defaultTo(0);
    t.boolean("isLocked").defaultTo(false);
    t.dateTime("temporaryLockDateEnd").nullable();
    t.integer("consecutiveFailedPasswordAttempts").defaultTo(0);
    t.string("selectedMfaMethod");
  });
  await createOnUpdateTrigger(knex, TableName.Users);
}

export async function down(knex: Knex): Promise<void> {
  await dropTables(knex, [TableName.Users]);
}
