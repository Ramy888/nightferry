import type { Knex } from "knex";
import { TableName } from "../../../../target/tables.ts";
import { up as createTokenTables } from "../../../../target/token-auth-method/migrations/20241014000000_base.ts";

export { down } from "../../../../target/token-auth-method/migrations/20241014000000_base.ts";

// Not upstream's: Nightferry's own base, `identity_access_tokens` as it stands just before upstream's
// `20250710022434_add-index-for-access-token`.
export async function up(knex: Knex): Promise<void> {
  await createTokenTables(knex);
  await knex.schema.alterTable(TableName.IdentityAccessToken, (t) => {
    t.string("identityUAClientSecretId").nullable().alter();
    t.string("authMethod").notNullable();
    t.bigInteger("accessTokenPeriod").defaultTo(0).notNullable();
  });
}
