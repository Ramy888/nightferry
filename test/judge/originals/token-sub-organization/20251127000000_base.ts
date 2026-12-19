import type { Knex } from "knex";
import { createParents, dropTables, TableName } from "../../../../target/tables.ts";
import { down as dropTokenTables, up as createTokenTables } from "../../../../target/token-auth-method/migrations/20241014000000_base.ts";

// Not upstream's: Nightferry's own base, `identity_access_tokens` as it stands just before upstream's
// `20251127192155_adds-sub-organization-id-to-identity-access-tokens`.
export async function up(knex: Knex): Promise<void> {
  await createTokenTables(knex);
  await createParents(knex, [TableName.Organization]);
  await knex.schema.alterTable(TableName.IdentityAccessToken, (t) => {
    t.string("authMethod").notNullable();
    t.bigInteger("accessTokenPeriod").notNullable().defaultTo(0);
    t.uuid("scopeOrgId").nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await dropTokenTables(knex);
  await dropTables(knex, [TableName.Organization]);
}
