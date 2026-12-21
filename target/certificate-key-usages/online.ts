import type { Knex } from "knex";

import { briefly } from "../certificates/online.ts";
import { TableName } from "../tables.ts";
import { CertKeyUsage } from "./certificate-types.ts";

const DEFAULT_KEY_USAGES = `ARRAY['${CertKeyUsage.DIGITAL_SIGNATURE}', '${CertKeyUsage.KEY_ENCIPHERMENT}']::text[]`;
const FUNCTION = "pki_key_usage_defaults";

/** The two tables, with how many rows one batch of the backfill updates. */
export const USAGE_TABLES = [
  { table: TableName.CertificateTemplate, trigger: "trg_certificate_templates_pki_key_usage_defaults", batchSize: 5000 },
  { table: TableName.Certificate, trigger: "trg_certificates_pki_key_usage_defaults", batchSize: 1000 },
];

// The running release writes neither column; it gets what the migration gives the rows from before. The next release
// writes "keyUsages" itself, and a template of its own keeps the NULL "extendedKeyUsages" that upstream leaves it.
export async function createDefaults(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${FUNCTION}() RETURNS trigger AS $$
    BEGIN
      IF NEW."keyUsages" IS NULL AND NEW."extendedKeyUsages" IS NULL THEN
        NEW."keyUsages" := ${DEFAULT_KEY_USAGES};
        NEW."extendedKeyUsages" := '{}'::text[];
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  for (const { table, trigger } of USAGE_TABLES) {
    // SHARE ROW EXCLUSIVE on the table, for a change to the catalog only.
    await briefly(knex, (trx) =>
      trx.raw(`CREATE OR REPLACE TRIGGER ${trigger} BEFORE INSERT OR UPDATE ON "${table}" FOR EACH ROW EXECUTE FUNCTION ${FUNCTION}()`),
    );
  }
}

export async function dropDefaults(knex: Knex): Promise<void> {
  for (const { table, trigger } of USAGE_TABLES) {
    // SHARE ROW EXCLUSIVE on the table, for a change to the catalog only.
    await briefly(knex, (trx) => trx.raw(`DROP TRIGGER IF EXISTS ${trigger} ON "${table}"`));
  }
  await knex.raw(`DROP FUNCTION IF EXISTS ${FUNCTION}()`);
}

/**
 * Gives every row without usages those of the migration, a batch of rows by id at a time, each in a short transaction of
 * its own. `runBackfill` cannot do this: it walks an integer key, and these tables have only a uuid. Running it again
 * passes over the rows that have usages already.
 */
export async function fillUsages(knex: Knex, { table, batchSize }: (typeof USAGE_TABLES)[number]): Promise<void> {
  let last: string | null = null;
  do {
    const after: string | null = last;
    last = await briefly(knex, async (trx): Promise<string | null> => {
      const { rows } = await trx.raw<{ rows: { id: string }[] }>(
        `WITH batch AS (
           SELECT "id" FROM "${table}" WHERE ?::uuid IS NULL OR "id" > ?::uuid ORDER BY "id" LIMIT ${batchSize}
         ), filled AS (
           UPDATE "${table}" AS t SET "keyUsages" = ${DEFAULT_KEY_USAGES}, "extendedKeyUsages" = '{}'::text[]
           FROM batch WHERE t."id" = batch."id" AND t."keyUsages" IS NULL AND t."extendedKeyUsages" IS NULL
         )
         SELECT "id"::text AS "id" FROM batch ORDER BY "id" DESC LIMIT 1`,
        [after, after],
      );
      return rows[0]?.id ?? null;
    });
  } while (last !== null);
}
