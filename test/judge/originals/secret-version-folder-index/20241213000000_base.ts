import type { Knex } from "knex";
import { createSecretTables } from "../../../../target/secret-version-slice.ts";
import { TableName } from "../../../../target/tables.ts";

export { down } from "../../../../target/secret-version-redaction/migrations/20260205000000_base.ts";

// Not upstream's: Nightferry's own base, `secret_versions_v2` as it stands just before upstream's
// `20241213122320_add-index-for-secret-version-v2-folder`.
export async function up(knex: Knex): Promise<void> {
  await createSecretTables(knex);
  await knex.schema.alterTable(TableName.SecretVersionV2, (t) => void t.dropIndex("folderId"));
}
