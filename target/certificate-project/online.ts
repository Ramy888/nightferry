import type { Knex } from "knex";

import { briefly } from "../certificates/online.ts";
import { TableName } from "../tables.ts";

const BATCH = 1000;
const SYNC = "certificates_project_from_authority";

/**
 * Gives a certificate the project of the authority that issued it whenever its authority is set, so the running release,
 * which writes only `caId`, keeps `projectId` right. Only the authority decides, so a release that writes both cannot
 * make them disagree. Revoking does not touch `caId`, so it does not fire this.
 */
export async function syncProject(trx: Knex.Transaction): Promise<void> {
  await trx.raw(`
    CREATE OR REPLACE FUNCTION ${SYNC}() RETURNS trigger AS $$
    BEGIN
      IF NEW."caId" IS NOT NULL THEN
        NEW."projectId" := (SELECT "projectId" FROM "${TableName.CertificateAuthority}" WHERE "id" = NEW."caId");
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await trx.raw(`
    CREATE OR REPLACE TRIGGER ${SYNC}
    BEFORE INSERT OR UPDATE OF "caId" ON "${TableName.Certificate}"
    FOR EACH ROW EXECUTE FUNCTION ${SYNC}()
  `);
}

export async function dropProjectSync(trx: Knex.Transaction): Promise<void> {
  await trx.raw(`DROP TRIGGER IF EXISTS ${SYNC} ON "${TableName.Certificate}"`);
  await trx.raw(`DROP FUNCTION IF EXISTS ${SYNC}()`);
}

/**
 * Sets the project of every certificate with an authority, 1,000 certificates by id at a time, each batch in a short
 * transaction of its own. `runBackfill` cannot do this: it walks an integer key, and `certificates` has only a uuid.
 * Running it again starts over, but changes only rows that are still wrong.
 */
export async function copyProjects(knex: Knex): Promise<void> {
  let last: string | null = null;
  do {
    const after: string | null = last;
    last = await briefly(knex, async (trx): Promise<string | null> => {
      const { rows } = await trx.raw<{ rows: { id: string }[] }>(
        `WITH batch AS (
           SELECT "id" FROM "${TableName.Certificate}" WHERE ?::uuid IS NULL OR "id" > ?::uuid ORDER BY "id" LIMIT ${BATCH}
         ), copied AS (
           UPDATE "${TableName.Certificate}" AS cert SET "projectId" = ca."projectId"
           FROM batch, "${TableName.CertificateAuthority}" AS ca
           WHERE cert."id" = batch."id" AND ca."id" = cert."caId" AND cert."projectId" IS DISTINCT FROM ca."projectId"
         )
         SELECT "id"::text AS "id" FROM batch ORDER BY "id" DESC LIMIT 1`,
        [after, after],
      );
      return rows[0]?.id ?? null;
    });
  } while (last !== null);
}
