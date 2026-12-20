import type { Knex } from "knex";

import { briefly } from "../../certificates/online.ts";
import { TableName } from "../../tables.ts";
import { copyProjects, defaultProject, dropProjectSync, syncProject } from "../online.ts";

// Every step commits on its own, so no lock outlives its step, and every step can run again after an interruption.
// A step that needs a strong lock waits at most 100 ms for it, lets the queued writes through and tries again.
export const config = { transaction: false };

const TABLE = TableName.Certificate;
// The name Knex gave the key in upstream's migration, so that the schema stays the same.
const PROJECT_KEY = "certificates_projectid_foreign";
const PROJECT_CHECK = "certificates_projectid_not_null";

async function hasConstraint(knex: Knex, name: string): Promise<boolean> {
  const { rows } = await knex.raw<{ rows: unknown[] }>(
    "SELECT 1 FROM pg_constraint WHERE conrelid = ?::regclass AND conname = ?",
    [TABLE, name],
  );
  return rows.length > 0;
}

async function isNullable(knex: Knex, column: string): Promise<boolean> {
  const { rows } = await knex.raw<{ rows: { nullable: boolean }[] }>(
    `SELECT is_nullable = 'YES' AS nullable FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = ? AND column_name = ?`,
    [TABLE, column],
  );
  return rows[0]?.nullable ?? false;
}

// Adds the key NOT VALID unless it exists, then always validates it, so a key an interrupted run left NOT VALID is
// finished too.
async function ensureProjectKey(knex: Knex): Promise<void> {
  if (!(await hasConstraint(knex, PROJECT_KEY))) {
    // SHARE ROW EXCLUSIVE on certificates and projects, for a change to the catalog only: NOT VALID reads no row.
    await briefly(knex, (trx) =>
      trx.raw(`
        ALTER TABLE "${TABLE}" ADD CONSTRAINT "${PROJECT_KEY}" FOREIGN KEY ("projectId")
        REFERENCES "${TableName.Project}" ("id") ON DELETE CASCADE NOT VALID
      `),
    );
  }
  // SHARE UPDATE EXCLUSIVE lets writes go on while the rows are read. Does nothing to a valid key.
  await knex.raw(`ALTER TABLE "${TABLE}" VALIDATE CONSTRAINT "${PROJECT_KEY}"`);
}

// Safe for the running release, whose inserts leave out the project: the trigger fills it in before Postgres checks.
// Without any project, a certificate without an authority has none to get, so the column stays nullable.
async function requireProject(knex: Knex): Promise<void> {
  if (!(await isNullable(knex, "projectId")) || (await defaultProject(knex)) === null) return;
  // ACCESS EXCLUSIVE, for a change to the catalog only. Dropped first in case an interrupted run left it NOT VALID.
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${TABLE}" DROP CONSTRAINT IF EXISTS "${PROJECT_CHECK}"`);
    await trx.raw(`ALTER TABLE "${TABLE}" ADD CONSTRAINT "${PROJECT_CHECK}" CHECK ("projectId" IS NOT NULL) NOT VALID`);
  });
  await knex.raw(`ALTER TABLE "${TABLE}" VALIDATE CONSTRAINT "${PROJECT_CHECK}"`);
  // The valid check spares SET NOT NULL from reading the rows. In one statement Postgres would drop the check first.
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${TABLE}" ALTER COLUMN "projectId" SET NOT NULL`);
    await trx.raw(`ALTER TABLE "${TABLE}" DROP CONSTRAINT "${PROJECT_CHECK}"`);
  });
}

async function allowNull(knex: Knex, column: string): Promise<void> {
  if (await isNullable(knex, column)) return;
  await briefly(knex, (trx) => trx.raw(`ALTER TABLE "${TABLE}" ALTER COLUMN "${column}" DROP NOT NULL`));
}

export async function up(knex: Knex): Promise<void> {
  // ACCESS EXCLUSIVE, for a change to the catalog only: a nullable column without a default rewrites no row. The column
  // and its trigger come together, so no certificate the running release issues afterwards lacks a project.
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${TABLE}" ADD COLUMN IF NOT EXISTS "projectId" varchar(255)`);
    await syncProject(trx);
  });
  // Locks one batch of rows at a time.
  await copyProjects(knex);
  await ensureProjectKey(knex);
  await requireProject(knex);
  await allowNull(knex, "caId");
  await allowNull(knex, "caCertId");
}

// Leaves "projectId" and its values in place, nullable: certificates the next release imported have nothing else. A
// later `up` fills in the rest. "caId" and "caCertId" stay nullable, as in upstream's `down`.
export async function down(knex: Knex): Promise<void> {
  // ACCESS EXCLUSIVE, for changes to the catalog only.
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${TABLE}" DROP CONSTRAINT IF EXISTS "${PROJECT_KEY}"`);
    await trx.raw(`ALTER TABLE "${TABLE}" DROP CONSTRAINT IF EXISTS "${PROJECT_CHECK}"`);
    if (await trx.schema.hasColumn(TABLE, "projectId")) {
      await trx.raw(`ALTER TABLE "${TABLE}" ALTER COLUMN "projectId" DROP NOT NULL`);
    }
    await dropProjectSync(trx);
  });
}
