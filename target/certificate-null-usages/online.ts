import type { Knex } from "knex";

import { briefly } from "../certificates/online.ts";
import { TableName } from "../tables.ts";

const TABLE = TableName.Certificate;
const FUNCTION = "certificate_strip_null_extended_key_usages";
export const TRIGGER = "certificate_keep_extended_key_usages_null_free";
const BATCH = 2000;

// The running release no longer stores an empty element, but an import from before that change can still be retried
// while the cleanup runs. The trigger leaves a NULL list NULL, as array_remove does.
export async function stripOnWrite(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${FUNCTION}() RETURNS trigger AS $$
    BEGIN
      NEW."extendedKeyUsages" := array_remove(NEW."extendedKeyUsages", NULL::text);
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  // SHARE ROW EXCLUSIVE on the table blocks every INSERT, UPDATE and DELETE while it is held, so the transaction holds
  // nothing else and gives up after lock_timeout rather than queue the app's writes behind it.
  await briefly(knex, (trx) =>
    trx.raw(`CREATE OR REPLACE TRIGGER ${TRIGGER} BEFORE INSERT OR UPDATE OF "extendedKeyUsages" ON "${TABLE}"
             FOR EACH ROW EXECUTE FUNCTION ${FUNCTION}()`),
  );
}

export async function dropStripOnWrite(knex: Knex): Promise<void> {
  // SHARE ROW EXCLUSIVE too, which blocks the app's writes: kept to this one statement, as above.
  await briefly(knex, (trx) => trx.raw(`DROP TRIGGER IF EXISTS ${TRIGGER} ON "${TABLE}"`));
  await knex.raw(`DROP FUNCTION IF EXISTS ${FUNCTION}()`);
}

/**
 * Takes the empty elements out of the usages, 2,000 certificates by id at a time, each batch in a short transaction of its
 * own. `runBackfill` cannot do this: it walks an integer key, and this table has only a uuid. Running it again passes over
 * the certificates that are clean already.
 */
export async function stripNullUsages(knex: Knex): Promise<void> {
  let last: string | null = null;
  do {
    const after: string | null = last;
    last = await briefly(knex, async (trx): Promise<string | null> => {
      const { rows } = await trx.raw<{ rows: { id: string }[] }>(
        `WITH batch AS (
           SELECT "id" FROM "${TABLE}" WHERE ?::uuid IS NULL OR "id" > ?::uuid ORDER BY "id" LIMIT ${BATCH}
         ), stripped AS (
           UPDATE "${TABLE}" AS t SET "extendedKeyUsages" = array_remove(t."extendedKeyUsages", NULL::text)
           FROM batch WHERE t."id" = batch."id" AND array_position(t."extendedKeyUsages", NULL::text) IS NOT NULL
         )
         SELECT "id"::text AS "id" FROM batch ORDER BY "id" DESC LIMIT 1`,
        [after, after],
      );
      return rows[0]?.id ?? null;
    });
  } while (last !== null);
}
