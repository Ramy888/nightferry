import type { Knex } from "knex";

import { briefly } from "../certificates/online.ts";
import { TableName } from "../tables.ts";

const BATCH = 1000;
export const SYNC = "certificates_project_from_authority";

// Projects mark none as the default, so a certificate without an authority goes to the first project by id. With no
// project at all, it has none to go to and keeps NULL.
const DEFAULT_PROJECT = `(SELECT "id" FROM "${TableName.Project}" ORDER BY "id" LIMIT 1)`;

/** The project a certificate without an authority gets, or null when there is no project. */
export async function defaultProject(knex: Knex): Promise<string | null> {
  const { rows } = await knex.raw<{ rows: { id: string | null }[] }>(`SELECT ${DEFAULT_PROJECT} AS "id"`);
  return rows[0]?.id ?? null;
}

/**
 * Gives a certificate the project of the authority that issued it whenever its authority is set, so the running release,
 * which writes only `caId`, keeps `projectId` right. Only the authority decides, so a release that writes both cannot
 * make them disagree. A certificate written without an authority or a project gets the default project. Revoking does
 * not touch `caId`, so it does not fire this.
 */
export async function syncProject(trx: Knex.Transaction): Promise<void> {
  await trx.raw(`
    CREATE OR REPLACE FUNCTION ${SYNC}() RETURNS trigger AS $$
    BEGIN
      IF NEW."caId" IS NOT NULL THEN
        NEW."projectId" := (SELECT "projectId" FROM "${TableName.CertificateAuthority}" WHERE "id" = NEW."caId");
      ELSIF NEW."projectId" IS NULL THEN
        NEW."projectId" := ${DEFAULT_PROJECT};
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
 * Sets the project of every certificate, 1,000 certificates by id at a time, each batch in a short transaction of its
 * own: the authority's project, else the one it has, else the default project. `runBackfill` cannot do this: it walks an
 * integer key, and `certificates` has only a uuid. Running it again starts over, but changes only rows that are still
 * wrong.
 */
export async function copyProjects(knex: Knex): Promise<void> {
  const fallback = await defaultProject(knex);
  let last: string | null = null;
  do {
    const after: string | null = last;
    last = await briefly(knex, async (trx): Promise<string | null> => {
      const { rows } = await trx.raw<{ rows: { id: string }[] }>(
        `WITH batch AS (
           SELECT cert."id", COALESCE(ca."projectId", cert."projectId", ?::varchar) AS "projectId"
           FROM "${TableName.Certificate}" AS cert
           LEFT JOIN "${TableName.CertificateAuthority}" AS ca ON ca."id" = cert."caId"
           WHERE ?::uuid IS NULL OR cert."id" > ?::uuid ORDER BY cert."id" LIMIT ${BATCH}
         ), copied AS (
           UPDATE "${TableName.Certificate}" AS cert SET "projectId" = batch."projectId"
           FROM batch
           WHERE cert."id" = batch."id" AND cert."projectId" IS DISTINCT FROM batch."projectId"
         )
         SELECT "id"::text AS "id" FROM batch ORDER BY "id" DESC LIMIT 1`,
        [fallback, after, after],
      );
      return rows[0]?.id ?? null;
    });
  } while (last !== null);
}
