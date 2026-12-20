import type { Knex } from "knex";
import { CertificateTableName as TableName } from "../certificate-slice.ts";
import { createOnUpdateTrigger } from "../triggers.ts";
import { addConstraint, fillListed, forgetBackfills, withShortLocks } from "./online.ts";
import { COLUMN_TRIGGER, fillFunctions, MIRROR_COLUMNS, MIRROR_TABLES, type Names, NEW, OLD, RESTORE_PROFILES, RESTORE_TEMPLATES } from "./sync.ts";

const PROFILES = TableName.PkiCertificateProfile;

async function sendAll(knex: Knex, statements: string[]): Promise<void> {
  for (const sql of statements) await knex.raw(sql);
}

async function createTwin(knex: Knex, to: Names, from: Names): Promise<void> {
  await withShortLocks(knex, async (trx) => {
    // This copies the checks and the indexes, but never a foreign key.
    await trx.raw(`CREATE TABLE IF NOT EXISTS "${to.table}" (LIKE "${from.table}" INCLUDING ALL)`);
    await createOnUpdateTrigger(trx, to.table);
  });
  await addConstraint(knex, {
    table: to.table,
    name: `${to.table}_projectid_foreign`,
    definition: `FOREIGN KEY ("projectId") REFERENCES "${TableName.Project}" (id) ON DELETE CASCADE`,
  });
}

/** Required through a check, which unlike SET NOT NULL alone reads the rows without holding up writes. */
async function requireColumn(knex: Knex, column: string): Promise<void> {
  const name = `${PROFILES}_has_${column}`;
  await addConstraint(knex, { table: PROFILES, name, definition: `CHECK ("${column}" IS NOT NULL)` });
  await withShortLocks(knex, (trx) =>
    trx.raw(`ALTER TABLE "${PROFILES}" ALTER COLUMN "${column}" SET NOT NULL, DROP CONSTRAINT "${name}"`),
  );
}

/** Puts the names `to` beside the names `from`, with the same rows, and keeps both in step from then on. */
export async function addNames(knex: Knex, to: Names, from: Names): Promise<void> {
  await createTwin(knex, to, from);
  await withShortLocks(knex, (trx) => sendAll(trx, [...MIRROR_TABLES, ...fillFunctions(to, from)]));
  await withShortLocks(knex, (trx) =>
    sendAll(trx, [`ALTER TABLE "${PROFILES}" ADD COLUMN IF NOT EXISTS "${to.column}" uuid`, ...MIRROR_COLUMNS]),
  );
  await fillListed(knex, {
    list: to.copyList,
    ids: `SELECT id FROM "${from.table}" AS source WHERE NOT EXISTS (SELECT 1 FROM "${to.table}" AS twin WHERE twin.id = source.id)`,
    fill: to.copy,
  });
  await fillListed(knex, { list: to.fillList, ids: `SELECT id FROM "${PROFILES}" WHERE "${to.column}" IS NULL`, fill: to.fill });
  // Not sooner: until every row is copied, it would refuse new profiles of the running release.
  await addConstraint(knex, {
    table: PROFILES,
    name: `${PROFILES}_${to.column.toLowerCase()}_foreign`,
    definition: `FOREIGN KEY ("${to.column}") REFERENCES "${to.table}" (id)`,
  });
  await requireColumn(knex, to.column);
}

/**
 * Gives the old names whatever only the new ones hold. The triggers leave nothing to do here, unless someone switched them off;
 * so this changes few rows or none, and needs no batches.
 */
export async function restoreOldNames(knex: Knex): Promise<void> {
  await withShortLocks(knex, async (trx) => {
    if ((await trx.schema.hasTable(OLD.table)) && (await trx.schema.hasTable(NEW.table))) await trx.raw(RESTORE_TEMPLATES);
    if ((await trx.schema.hasColumn(PROFILES, OLD.column)) && (await trx.schema.hasColumn(PROFILES, NEW.column))) {
      await trx.raw(RESTORE_PROFILES);
    }
  });
}

/** Drops the names `gone` and everything that kept them in step with the names `kept`. */
export async function dropNames(knex: Knex, gone: Names, kept: Names): Promise<void> {
  if (!(await knex.schema.hasTable(kept.table)) || !(await knex.schema.hasColumn(PROFILES, kept.column))) {
    throw new Error(`${kept.table} and ${kept.column} have to exist before ${gone.table} and ${gone.column} can go`);
  }
  await withShortLocks(knex, (trx) =>
    sendAll(trx, [
      `DROP TRIGGER IF EXISTS "${COLUMN_TRIGGER}" ON "${PROFILES}"`,
      `ALTER TABLE "${PROFILES}" DROP COLUMN IF EXISTS "${gone.column}"`,
      "DROP FUNCTION IF EXISTS certificate_profiles_policy",
    ]),
  );
  await withShortLocks(knex, async (trx) => {
    const lists = [OLD, NEW].flatMap(({ copyList, fillList }) => [copyList, fillList]);
    await sendAll(trx, [
      `DROP TRIGGER IF EXISTS mirror ON "${kept.table}"`,
      `DROP TRIGGER IF EXISTS take_turns ON "${kept.table}"`,
      `DROP TABLE IF EXISTS "${gone.table}", ${lists.join(", ")}`,
      "DROP FUNCTION IF EXISTS certificate_templates_to_policies, certificate_policies_to_templates, certificate_policies_take_turns",
      `DROP FUNCTION IF EXISTS ${[OLD, NEW].flatMap(({ copy, fill }) => [copy, fill]).join(", ")}`,
    ]);
    await forgetBackfills(trx, lists);
  });
}
