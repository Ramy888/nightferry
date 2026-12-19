import type { Knex } from "knex";

import { TableName } from "../../tables.ts";
import { ensureConstraint, validateConstraint, withShortWaits } from "../online.ts";

// Every step commits on its own, so no lock outlives it, and every step can be run again.
export const config = { transaction: false };

const PROJECT_KEY = "certificates_projectid_foreign";
const BATCH_SIZE = 1000;

async function addProjectId(knex: Knex): Promise<void> {
  await withShortWaits(knex, async (trx) => {
    if (await trx.schema.hasColumn(TableName.Certificate, "projectId")) return;
    await trx.schema.alterTable(TableName.Certificate, (t) => {
      t.string("projectId").nullable();
    });
  });
}

// A certificate without an authority keeps the project it was sent with: there is nothing to take one from.
async function keepInStep(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE OR REPLACE FUNCTION fn_certificate_sync_project_id() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW."caId" IS NOT NULL AND (TG_OP = 'INSERT' OR NEW."caId" IS DISTINCT FROM OLD."caId") THEN
        SELECT ca."projectId" INTO NEW."projectId" FROM "${TableName.CertificateAuthority}" ca WHERE ca.id = NEW."caId";
      END IF;
      RETURN NEW;
    END;
    $$
  `);
  await withShortWaits(knex, async (trx) => {
    await trx.raw(`DROP TRIGGER IF EXISTS trg_certificate_sync_project_id ON "${TableName.Certificate}"`);
    await trx.raw(`
      CREATE TRIGGER trg_certificate_sync_project_id
      BEFORE INSERT OR UPDATE OF "caId" ON "${TableName.Certificate}"
      FOR EACH ROW EXECUTE FUNCTION fn_certificate_sync_project_id()
    `);
  });
}

/** Fills the batch of certificates that follows id `after`, and returns the last id in it, or null when none are left. */
async function fillBatch(knex: Knex, after: string | null): Promise<string | null> {
  const { rows } = await knex.raw<{ rows: { id: string }[] }>(
    `WITH batch AS MATERIALIZED (
       SELECT id, "caId" FROM "${TableName.Certificate}"
       WHERE ?::uuid IS NULL OR id > ?::uuid
       ORDER BY id LIMIT ${BATCH_SIZE}
     ), filled AS (
       UPDATE "${TableName.Certificate}" cert
       SET "projectId" = ca."projectId"
       FROM batch JOIN "${TableName.CertificateAuthority}" ca ON ca.id = batch."caId"
       WHERE cert.id = batch.id AND cert."projectId" IS NULL
     )
     SELECT id FROM batch ORDER BY id DESC LIMIT 1`,
    [after, after],
  );
  return rows[0]?.id ?? null;
}

async function fillProjectIds(knex: Knex): Promise<void> {
  const fillAfter = (after: string | null) => withShortWaits(knex, (trx) => fillBatch(trx, after));
  let last = await fillAfter(null);
  while (last !== null) last = await fillAfter(last);
}

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.Certificate))) return;
  await addProjectId(knex);
  await keepInStep(knex);
  await ensureConstraint(
    knex,
    TableName.Certificate,
    PROJECT_KEY,
    `FOREIGN KEY ("projectId") REFERENCES "${TableName.Project}" (id) ON DELETE CASCADE`,
  );
  await fillProjectIds(knex);
  await validateConstraint(knex, TableName.Certificate, PROJECT_KEY);
  // setNullable changes only the nullability; `.nullable().alter()` would add an ALTER COLUMN TYPE that is not needed.
  await withShortWaits(knex, (trx) =>
    trx.schema.alterTable(TableName.Certificate, (t) => {
      t.setNullable("caId");
      t.setNullable("caCertId");
    }),
  );
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(TableName.Certificate)) {
    await withShortWaits(knex, async (trx) => {
      await trx.raw(`DROP TRIGGER IF EXISTS trg_certificate_sync_project_id ON "${TableName.Certificate}"`);
      await trx.raw("DROP FUNCTION IF EXISTS fn_certificate_sync_project_id()");
      if (!(await trx.schema.hasColumn(TableName.Certificate, "projectId"))) return;
      // This takes the foreign key with it, also when an interrupted run has not added one yet.
      await trx.schema.alterTable(TableName.Certificate, (t) => {
        t.dropColumn("projectId");
      });
    });
  }

  // caId and caCertId stay nullable, as they are in the base; an imported certificate has neither.
}
