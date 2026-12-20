import type { Knex } from "knex";

import { TableName } from "../../tables.ts";
import { changeTable } from "../table-change.ts";

// A person runs this, in low traffic, once every login brings an auth method and the tokens without one are dealt with.

const FILLED_CHECK = "identity_access_tokens_auth_method_filled";
const TABLE = `"${TableName.IdentityAccessToken}"`;

async function assertFilled(knex: Knex): Promise<void> {
  const row = await knex(TableName.IdentityAccessToken).whereNull("authMethod").count({ left: "*" }).first();
  const left = Number(row?.left);
  if (left > 0) throw new Error(`${left} access tokens have no auth method, so the column stays nullable`);
}

// Postgres skips the scan of SET NOT NULL, which would block every write, when a validated check already proves it.
export async function up(knex: Knex): Promise<void> {
  await assertFilled(knex);
  await changeTable(knex, TableName.IdentityAccessToken, async (trx) => {
    await trx.schema.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${FILLED_CHECK}`);
    await trx.schema.raw(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${FILLED_CHECK} CHECK ("authMethod" IS NOT NULL) NOT VALID`);
  });
  await changeTable(knex, TableName.IdentityAccessToken, async (trx) => {
    await trx.schema.raw(`ALTER TABLE ${TABLE} VALIDATE CONSTRAINT ${FILLED_CHECK}`);
  });
  await changeTable(knex, TableName.IdentityAccessToken, async (trx) => {
    await trx.schema.alterTable(TableName.IdentityAccessToken, (t) => {
      t.dropNullable("authMethod");
    });
    await trx.schema.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT ${FILLED_CHECK}`);
  });
}

export async function down(knex: Knex): Promise<void> {
  await changeTable(knex, TableName.IdentityAccessToken, async (trx) => {
    await trx.schema.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${FILLED_CHECK}`);
    await trx.schema.alterTable(TableName.IdentityAccessToken, (t) => {
      t.setNullable("authMethod");
    });
  });
}

const config = { transaction: false };
export { config };
