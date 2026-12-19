import type { Knex } from "knex";

import { TableName } from "../../tables.ts";
import { ensureConstraint, validateConstraint, withShortWaits } from "../online.ts";

export const config = { transaction: false };

const HAS_PROJECT = "certificates_projectid_present";

/** Once the check is in place it refuses every write to such a certificate, so they have to be found before. */
async function refuseOrphans(knex: Knex): Promise<void> {
  const { rows } = await knex.raw<{ rows: { n: number }[] }>(
    `SELECT count(*)::int AS n FROM "${TableName.Certificate}" WHERE "projectId" IS NULL`,
  );
  const orphans = rows[0]?.n ?? 0;
  if (orphans > 0) throw new Error(`${orphans} certificates have neither a project nor an authority to take one from`);
}

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.Certificate))) return;
  await refuseOrphans(knex);
  await ensureConstraint(knex, TableName.Certificate, HAS_PROJECT, `CHECK ("projectId" IS NOT NULL)`);
  await validateConstraint(knex, TableName.Certificate, HAS_PROJECT);
  // The validated check spares SET NOT NULL its scan of the table under the strongest lock.
  await withShortWaits(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${TableName.Certificate}" ALTER COLUMN "projectId" SET NOT NULL`);
    await trx.raw(`ALTER TABLE "${TableName.Certificate}" DROP CONSTRAINT "${HAS_PROJECT}"`);
  });
}

export async function down(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.Certificate))) return;
  await withShortWaits(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${TableName.Certificate}" DROP CONSTRAINT IF EXISTS "${HAS_PROJECT}"`);
    await trx.schema.alterTable(TableName.Certificate, (t) => {
      t.setNullable("projectId");
    });
  });
}
