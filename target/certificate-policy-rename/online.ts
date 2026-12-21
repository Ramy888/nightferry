import type { Knex } from "knex";

import { briefly } from "../certificates/online.ts";
import { CertificateTableName as TableName } from "../certificate-slice.ts";
import { createOnUpdateTrigger } from "../triggers.ts";

/** One release's names: the table of policies and the column of a profile that points into it. */
export interface Shape {
  table: string;
  column: string;
}

export const OLD: Shape = { table: TableName.PkiCertificateTemplateV2, column: "certificateTemplateId" };
export const NEW: Shape = { table: TableName.PkiCertificatePolicy, column: "certificatePolicyId" };

const PROFILES = TableName.PkiCertificateProfile;
const BATCH = 1000;
/** Set for the transaction of a copy: copied rows need no mirroring, and copying ids is no edit by a user. */
const COPYING = "certificate_policy.copying";
// Sorts after `pki_certificate_profiles_updatedAt`, so it runs last and can keep `updatedAt` while ids are copied.
export const PROFILE_SYNC = "sync_certificate_profile_policy_id";
const LOCK = "lock_certificate_policy_sync";

export const mirrorInto = (table: string): string => `mirror_into_${table}`;
const keyOf = (column: string): string => `${PROFILES}_${column.toLowerCase()}_foreign`;
const checkOf = (column: string): string => `${PROFILES}_${column.toLowerCase()}_not_null`;
const quote = (name: string): string => `"${name}"`;

async function columnsOf(knex: Knex, table: string): Promise<string[]> {
  const { rows } = await knex.raw<{ rows: { name: string }[] }>(
    `SELECT column_name AS name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = ? ORDER BY ordinal_position`,
    [table],
  );
  return rows.map(({ name }) => name);
}

/** The columns of `table`'s unique indexes but `id`: writing one of them takes FOR UPDATE, even with the same value. */
async function keysOf(knex: Knex, table: string): Promise<string[]> {
  const { rows } = await knex.raw<{ rows: { name: string }[] }>(
    `SELECT DISTINCT a.attname AS name FROM pg_index AS i
     JOIN pg_attribute AS a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
     WHERE i.indrelid = ?::regclass AND i.indisunique AND a.attname <> 'id' ORDER BY 1`,
    [table],
  );
  return rows.map(({ name }) => name);
}

const assign = (columns: string[], from: string): string =>
  columns.map((column) => `${quote(column)} = ${from}.${quote(column)}`).join(", ");
const fields = (columns: string[], of: string): string => columns.map((column) => `${of}.${quote(column)}`).join(", ");

/** Writes `columns` of the twin only where they differ, so an update that changes none of them locks nothing. */
const updateTwin = (target: string, columns: string[]): string => `
  UPDATE "${target}" AS twin SET ${assign(columns, "NEW")}
  WHERE twin."id" = NEW."id" AND (${fields(columns, "twin")}) IS DISTINCT FROM (${fields(columns, "NEW")});`;

/**
 * Writes every insert, update and delete of a row of `source` through to `target`. A write of the other trigger is not
 * mirrored back.
 *
 * A profile being written holds FOR KEY SHARE on both twins for its two foreign keys. An upsert or a write of a key
 * column would wait for it with FOR UPDATE, which let a profile of the next release deadlock; so a twin that exists gets
 * its key columns only when they changed, and the rest by a plain UPDATE, which takes FOR NO KEY UPDATE. The upsert is
 * only for a twin the copy has not committed yet.
 */
async function mirror(trx: Knex.Transaction, source: string, target: string, columns: string[]): Promise<void> {
  const name = mirrorInto(target);
  const keys = await keysOf(trx, source);
  const others = columns.filter((column) => column !== "id" && !keys.includes(column));
  await trx.raw(`
    CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger AS $$
    BEGIN
      IF pg_trigger_depth() > 1 OR current_setting('${COPYING}', true) = 'on' THEN
        RETURN NULL;
      END IF;
      IF TG_OP = 'DELETE' THEN
        DELETE FROM "${target}" WHERE "id" = OLD."id";
        RETURN NULL;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM "${target}" WHERE "id" = NEW."id") THEN
        INSERT INTO "${target}" (${columns.map(quote).join(", ")})
        VALUES (${columns.map((column) => `NEW.${quote(column)}`).join(", ")})
        ON CONFLICT ("id") DO UPDATE SET ${assign([...keys, ...others], "EXCLUDED")};
        RETURN NULL;
      END IF;
      ${updateTwin(target, keys)}
      ${updateTwin(target, others)}
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql
  `);
  await trx.raw(`
    CREATE OR REPLACE TRIGGER ${name}
    AFTER INSERT OR UPDATE OR DELETE ON "${source}"
    FOR EACH ROW EXECUTE FUNCTION ${name}()
  `);
}

/**
 * An update through one table locks its row there before the mirror locks the twin, so two releases updating the same
 * policy through different tables would deadlock. Updates and deletes of either table take this lock first instead.
 */
async function serializeUpdates(trx: Knex.Transaction): Promise<void> {
  await trx.raw(`
    CREATE OR REPLACE FUNCTION ${LOCK}() RETURNS trigger AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended('${LOCK}', 0));
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql
  `);
  for (const { table } of [OLD, NEW]) {
    await trx.raw(`
      CREATE OR REPLACE TRIGGER ${LOCK}
      BEFORE UPDATE OR DELETE ON "${table}"
      FOR EACH STATEMENT EXECUTE FUNCTION ${LOCK}()
    `);
  }
}

/** Keeps both columns of a profile equal, whichever of them a release writes. */
async function syncProfile(trx: Knex.Transaction): Promise<void> {
  const [policy, template] = [`NEW.${quote(NEW.column)}`, `NEW.${quote(OLD.column)}`];
  await trx.raw(`
    CREATE OR REPLACE FUNCTION ${PROFILE_SYNC}() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        ${policy} := COALESCE(${policy}, ${template});
        ${template} := COALESCE(${template}, ${policy});
        RETURN NEW;
      END IF;
      IF ${policy} IS DISTINCT FROM OLD.${quote(NEW.column)} THEN
        ${template} := ${policy};
      ELSIF ${template} IS DISTINCT FROM OLD.${quote(OLD.column)} THEN
        ${policy} := ${template};
      END IF;
      IF current_setting('${COPYING}', true) = 'on' THEN
        NEW."updatedAt" := OLD."updatedAt";
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await trx.raw(`
    CREATE OR REPLACE TRIGGER ${PROFILE_SYNC}
    BEFORE INSERT OR UPDATE ON "${PROFILES}"
    FOR EACH ROW EXECUTE FUNCTION ${PROFILE_SYNC}()
  `);
}

async function dropSync(trx: Knex.Transaction): Promise<void> {
  for (const { table } of [OLD, NEW]) {
    if (!(await trx.schema.hasTable(table))) continue;
    await trx.raw(`DROP TRIGGER IF EXISTS ${LOCK} ON "${table}"`);
    for (const other of [OLD, NEW]) await trx.raw(`DROP TRIGGER IF EXISTS ${mirrorInto(other.table)} ON "${table}"`);
  }
  await trx.raw(`DROP TRIGGER IF EXISTS ${PROFILE_SYNC} ON "${PROFILES}"`);
  for (const name of [LOCK, PROFILE_SYNC, mirrorInto(OLD.table), mirrorInto(NEW.table)]) {
    await trx.raw(`DROP FUNCTION IF EXISTS ${name}()`);
  }
}

/**
 * Creates `to.table` like `from.table` unless it exists, and the triggers that keep the two equal. SHARE ROW EXCLUSIVE on
 * both tables and on projects, for changes to the catalog only: the new table is empty.
 */
export function createTable(knex: Knex, from: Shape, to: Shape): Promise<void> {
  return briefly(knex, async (trx) => {
    if (!(await trx.schema.hasTable(to.table))) {
      await trx.raw(`CREATE TABLE "${to.table}" (LIKE "${from.table}" INCLUDING ALL)`);
      await trx.raw(`
        ALTER TABLE "${to.table}" ADD CONSTRAINT "${to.table}_projectid_foreign"
        FOREIGN KEY ("projectId") REFERENCES "${TableName.Project}" ("id") ON DELETE CASCADE
      `);
      await createOnUpdateTrigger(trx, to.table);
    }
    const columns = await columnsOf(trx, from.table);
    await mirror(trx, from.table, to.table, columns);
    await mirror(trx, to.table, from.table, columns);
    await serializeUpdates(trx);
  });
}

/**
 * Runs `copy` on batches of up to 1,000 rows of `table` by id, each in a short transaction of its own, until it runs out.
 * `runBackfill` cannot do this: it walks an integer key, and these tables have only a uuid. `copy` returns the last id
 * of its batch.
 */
async function inBatches(knex: Knex, copy: (trx: Knex.Transaction, after: string | null) => Promise<string | null>): Promise<void> {
  let last: string | null = null;
  do {
    const after: string | null = last;
    last = await briefly(knex, async (trx) => {
      await trx.raw(`SET LOCAL ${COPYING} = 'on'`);
      return copy(trx, after);
    });
  } while (last !== null);
}

const lastId = (result: { rows: { id: string }[] }): string | null => result.rows[0]?.id ?? null;

/**
 * Copies the rows that `to.table` lacks. KEY SHARE keeps a row from being deleted before its copy is in, and lets updates
 * through: the mirror writes those into the copy, or in place of it. Running it again copies only rows still missing.
 */
export async function copyRows(knex: Knex, from: Shape, to: Shape): Promise<void> {
  const list = (await columnsOf(knex, from.table)).map(quote).join(", ");
  await inBatches(knex, async (trx, after) =>
    lastId(
      await trx.raw(
        `WITH batch AS (
           SELECT ${list} FROM "${from.table}" WHERE ?::uuid IS NULL OR "id" > ?::uuid ORDER BY "id" LIMIT ${BATCH}
           FOR KEY SHARE
         ), copied AS (
           INSERT INTO "${to.table}" (${list}) SELECT ${list} FROM batch ON CONFLICT ("id") DO NOTHING
         )
         SELECT "id"::text AS "id" FROM batch ORDER BY "id" DESC LIMIT 1`,
        [after, after],
      ),
    ),
  );
}

/** ACCESS EXCLUSIVE on profiles, for a change to the catalog only: a nullable column without a default rewrites no row. */
export function addColumn(knex: Knex, to: Shape): Promise<void> {
  return briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${PROFILES}" ADD COLUMN IF NOT EXISTS "${to.column}" uuid`);
    await syncProfile(trx);
  });
}

/** Copies `from.column` into `to.column` where they differ. Running it again changes only rows still different. */
export function copyIds(knex: Knex, from: Shape, to: Shape): Promise<void> {
  return inBatches(knex, async (trx, after) =>
    lastId(
      await trx.raw(
        `WITH batch AS (
           SELECT "id" FROM "${PROFILES}" WHERE ?::uuid IS NULL OR "id" > ?::uuid ORDER BY "id" LIMIT ${BATCH}
         ), copied AS (
           UPDATE "${PROFILES}" AS profile SET "${to.column}" = profile."${from.column}" FROM batch
           WHERE profile."id" = batch."id" AND profile."${to.column}" IS DISTINCT FROM profile."${from.column}"
         )
         SELECT "id"::text AS "id" FROM batch ORDER BY "id" DESC LIMIT 1`,
        [after, after],
      ),
    ),
  );
}

async function hasConstraint(knex: Knex, name: string): Promise<boolean> {
  const { rows } = await knex.raw<{ rows: unknown[] }>("SELECT 1 FROM pg_constraint WHERE conrelid = ?::regclass AND conname = ?", [
    PROFILES,
    name,
  ]);
  return rows.length > 0;
}

/** Adds the key NOT VALID unless it exists, then always validates it, so one an interrupted run left NOT VALID is finished. */
export async function ensureKey(knex: Knex, to: Shape): Promise<void> {
  const key = keyOf(to.column);
  if (!(await hasConstraint(knex, key))) {
    // SHARE ROW EXCLUSIVE on both tables, for a change to the catalog only: NOT VALID reads no row.
    await briefly(knex, (trx) =>
      trx.raw(`
        ALTER TABLE "${PROFILES}" ADD CONSTRAINT "${key}" FOREIGN KEY ("${to.column}")
        REFERENCES "${to.table}" ("id") NOT VALID
      `),
    );
  }
  // SHARE UPDATE EXCLUSIVE lets writes go on while the rows are read. Does nothing to a valid key.
  await knex.raw(`ALTER TABLE "${PROFILES}" VALIDATE CONSTRAINT "${key}"`);
}

async function isNullable(knex: Knex, column: string): Promise<boolean> {
  const { rows } = await knex.raw<{ rows: { nullable: boolean }[] }>(
    `SELECT is_nullable = 'YES' AS nullable FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = ? AND column_name = ?`,
    [PROFILES, column],
  );
  return rows[0]?.nullable ?? false;
}

/** Safe for the release that writes only the other column: the trigger fills this one in before Postgres checks. */
export async function requireColumn(knex: Knex, to: Shape): Promise<void> {
  if (!(await isNullable(knex, to.column))) return;
  const check = checkOf(to.column);
  if (!(await hasConstraint(knex, check))) {
    // ACCESS EXCLUSIVE, for a change to the catalog only: NOT VALID reads no row.
    await briefly(knex, (trx) =>
      trx.raw(`ALTER TABLE "${PROFILES}" ADD CONSTRAINT "${check}" CHECK ("${to.column}" IS NOT NULL) NOT VALID`),
    );
  }
  // Finishes a check that an interrupted run left NOT VALID too.
  await knex.raw(`ALTER TABLE "${PROFILES}" VALIDATE CONSTRAINT "${check}"`);
  // The valid check spares SET NOT NULL from reading the rows. In one statement Postgres would drop the check first.
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${PROFILES}" ALTER COLUMN "${to.column}" SET NOT NULL`);
    await trx.raw(`ALTER TABLE "${PROFILES}" DROP CONSTRAINT "${check}"`);
  });
}

/** Adds the shape `to` beside `from`, fills it and keeps both equal. Every step can run again after an interruption. */
export async function expand(knex: Knex, from: Shape, to: Shape): Promise<void> {
  await createTable(knex, from, to);
  await copyRows(knex, from, to);
  await addColumn(knex, to);
  await copyIds(knex, from, to);
  await ensureKey(knex, to);
  await requireColumn(knex, to);
}

/**
 * Stops keeping the shapes equal and removes `gone`, its key with its column. ACCESS EXCLUSIVE on both tables and on
 * profiles, for changes to the catalog only.
 */
export function collapse(knex: Knex, gone: Shape): Promise<void> {
  return briefly(knex, async (trx) => {
    await dropSync(trx);
    await trx.raw(`ALTER TABLE "${PROFILES}" DROP COLUMN IF EXISTS "${gone.column}"`);
    await trx.raw(`DROP TABLE IF EXISTS "${gone.table}"`);
  });
}
