import type { Knex } from "knex";

import { briefly } from "../../certificates/online.ts";
import { TableName } from "../../tables.ts";
import * as migration from "../migrations/20260205204147_redact-secret-version-values.ts";

// What upstream's `down` did. A person signs and runs it, once no running release redacts a version or names its
// parent: it destroys every redaction and every parent.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  await migration.down(knex);
  // ACCESS EXCLUSIVE, for a change to the catalog only: dropping a column rewrites no row.
  await briefly(knex, (trx) =>
    trx.raw(`
      ALTER TABLE "${TableName.SecretVersionV2}"
        DROP COLUMN IF EXISTS "redactedByUserId",
        DROP COLUMN IF EXISTS "redactedAt",
        DROP COLUMN IF EXISTS "isRedacted",
        DROP COLUMN IF EXISTS "parentVersionId"
    `),
  );
}

// Restores the columns, the parentVersionId index and both foreign keys by calling migration.up; only the redacted data
// itself is gone.
export async function down(knex: Knex): Promise<void> {
  await migration.up(knex);
}
