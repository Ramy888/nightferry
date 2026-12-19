import type { Client } from "pg";
import { z } from "zod";

const tableShape = z.object({
  /** Identifies the table itself, so one dropped and created again is told apart. */
  oid: z.number(),
  columns: z.record(
    z.string(),
    z.object({
      /** Never reused by Postgres, so a column dropped and added again is told apart. */
      number: z.number(),
      type: z.string(),
      nullable: z.boolean(),
      default: z.string().nullable(),
    }),
  ),
  /** `definition` holds the method, the columns or expressions and the predicate. */
  indexes: z.array(z.object({ definition: z.string(), unique: z.boolean(), valid: z.boolean() })),
  constraints: z.array(z.object({ kind: z.string(), definition: z.string(), validated: z.boolean() })),
  triggers: z.array(z.object({ definition: z.string(), enabled: z.boolean() })),
});

export const schemaShape = z.record(z.string(), tableShape);

export type Table = z.infer<typeof tableShape>;
export type Schema = z.infer<typeof schemaShape>;

export interface SchemaDifferences {
  missing: string[];
  loosened: string[];
  destroyed: string[];
}

const KNEX_TABLES = ["knex_migrations", "knex_migrations_lock"];

const TABLES_SQL = `
SELECT c.oid AS oid, c.relname AS name
FROM pg_class c
WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relname <> ALL ($1)
ORDER BY c.relname COLLATE "C"`;

// Postgres 18 can mark a column NOT NULL through a constraint that is not validated; that is not NOT NULL yet.
const COLUMNS_SQL = `
SELECT a.attrelid AS oid, a.attname AS name, a.attnum::int AS number,
       format_type(a.atttypid, a.atttypmod) AS type,
       NOT a.attnotnull OR EXISTS (
         SELECT 1 FROM pg_constraint n
         WHERE n.conrelid = a.attrelid AND n.contype = 'n' AND n.conkey = ARRAY[a.attnum] AND NOT n.convalidated
       ) AS nullable,
       CASE WHEN a.attidentity <> '' THEN 'identity'
            WHEN a.attgenerated <> '' THEN 'generated as ' || pg_get_expr(d.adbin, d.adrelid)
            ELSE pg_get_expr(d.adbin, d.adrelid) END AS "default"
FROM pg_attribute a
LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE a.attrelid = ANY ($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attrelid, a.attnum`;

const INDEXES_SQL = `
SELECT i.indrelid AS oid, substring(pg_get_indexdef(i.indexrelid) FROM ' USING (.*)$') AS definition,
       i.indisunique AS "unique", i.indisvalid AND i.indisready AND i.indislive AS valid
FROM pg_index i
WHERE i.indrelid = ANY ($1::oid[])
ORDER BY i.indexrelid`;

const CONSTRAINTS_SQL = `
SELECT c.conrelid AS oid,
       CASE c.contype WHEN 'c' THEN 'check' WHEN 'f' THEN 'foreign key' WHEN 'p' THEN 'primary key'
                      WHEN 'u' THEN 'unique constraint' WHEN 'x' THEN 'exclusion constraint' ELSE 'constraint' END AS kind,
       regexp_replace(pg_get_constraintdef(c.oid), ' NOT VALID$', '') AS definition, c.convalidated AS validated
FROM pg_constraint c
WHERE c.conrelid = ANY ($1::oid[]) AND c.contype <> 'n'
ORDER BY c.oid`;

const TRIGGERS_SQL = `
SELECT t.tgrelid AS oid,
       replace(pg_get_triggerdef(t.oid), 'CREATE TRIGGER ' || quote_ident(t.tgname) || ' ', '') AS definition,
       t.tgenabled IN ('O', 'A') AS enabled
FROM pg_trigger t
WHERE t.tgrelid = ANY ($1::oid[]) AND NOT t.tgisinternal
ORDER BY t.oid`;

type Owned<T> = T & { oid: number };

/** Reads the public schema, without Knex's own tables, from the catalogs. */
export async function readSchema(client: Client): Promise<Schema> {
  const tables = (await client.query<{ oid: number; name: string }>(TABLES_SQL, [KNEX_TABLES])).rows;
  const oids = tables.map(({ oid }) => oid);
  const byTable = async <T>(sql: string): Promise<(oid: number) => T[]> => {
    const { rows } = await client.query<Owned<T & object>>(sql, [oids]);
    return (wanted) => rows.filter(({ oid }) => oid === wanted).map(({ oid: _, ...rest }) => rest as T);
  };
  const columns = await byTable<Table["columns"][string] & { name: string }>(COLUMNS_SQL);
  const indexes = await byTable<Table["indexes"][number]>(INDEXES_SQL);
  const constraints = await byTable<Table["constraints"][number]>(CONSTRAINTS_SQL);
  const triggers = await byTable<Table["triggers"][number]>(TRIGGERS_SQL);
  return Object.fromEntries(
    tables.map(({ oid, name }) => [
      name,
      {
        oid,
        columns: Object.fromEntries(columns(oid).map(({ name: column, ...rest }) => [column, rest])),
        indexes: indexes(oid),
        constraints: constraints(oid),
        triggers: triggers(oid),
      },
    ]),
  );
}

/** An index, a constraint or a trigger, reduced to what comparing it takes. */
interface Part {
  label: string;
  /** Why it does not count although it exists. */
  flaw?: string;
}

const partsOf = (name: string, table: Table): Part[] => [
  ...table.indexes.map(({ definition, unique, valid }) => ({
    label: `${unique ? "unique index" : "index"} on ${name} using ${definition}`,
    flaw: valid ? undefined : "is invalid",
  })),
  ...table.constraints.map(({ kind, definition, validated }) => ({
    label: `${kind} on ${name}, ${definition},`,
    flaw: validated ? undefined : "is not validated",
  })),
  ...table.triggers.map(({ definition, enabled }) => ({
    label: `trigger on ${name}, ${definition},`,
    flaw: enabled ? undefined : "is disabled",
  })),
];

const EMPTY: Table = { oid: 0, columns: {}, indexes: [], constraints: [], triggers: [] };

type Column = Table["columns"][string];

function columnProblems(label: string, wanted: Column, got: Column): { sentence: string; same: (was: Column) => boolean }[] {
  const problems = [];
  if (got.type !== wanted.type) {
    problems.push({ sentence: `${label} has type ${got.type} instead of ${wanted.type}`, same: (was: Column) => was.type === wanted.type });
  }
  if (!wanted.nullable && got.nullable) {
    problems.push({ sentence: `${label} is not NOT NULL`, same: (was: Column) => !was.nullable });
  }
  if (wanted.default !== null && got.default !== wanted.default) {
    const found = got.default === null ? "no default" : `default ${got.default}`;
    problems.push({ sentence: `${label} has ${found} instead of default ${wanted.default}`, same: (was: Column) => was.default === wanted.default });
  }
  return problems;
}

function compareColumns(name: string, was: Table, wanted: Table, got: Table, found: SchemaDifferences): void {
  for (const [column, target] of Object.entries(wanted.columns)) {
    const old = was.columns[column];
    const delivered = got.columns[column];
    const label = `${name}.${column}`;
    if (delivered === undefined) {
      if (old === undefined) found.missing.push(`column ${label} (${target.type}) was not added`);
      continue;
    }
    for (const { sentence, same } of columnProblems(label, target, delivered)) {
      (old !== undefined && same(old) ? found.loosened : found.missing).push(sentence);
    }
  }
}

function compareParts(name: string, was: Table, wanted: Table, got: Table, found: SchemaDifferences): void {
  const old = partsOf(name, was);
  const delivered = partsOf(name, got);
  for (const { label, flaw } of partsOf(name, wanted)) {
    const twins = delivered.filter((part) => part.label === label);
    if (twins.some((part) => part.flaw === undefined || part.flaw === flaw)) continue;
    const problem = twins[0] === undefined ? "does not exist" : `exists but ${twins[0].flaw}`;
    const had = old.some((part) => part.label === label && part.flaw === undefined);
    (had ? found.loosened : found.missing).push(`${label} ${problem}`);
  }
}

function destroyedBy(before: Schema, rewritten: Schema): string[] {
  const destroyed: string[] = [];
  for (const [name, was] of Object.entries(before)) {
    const got = rewritten[name];
    if (got?.oid !== was.oid) {
      destroyed.push(`table ${name} ${got ? "was dropped and created again" : "is gone"}`);
      continue;
    }
    for (const [column, { number }] of Object.entries(was.columns)) {
      const kept = got.columns[column];
      if (kept?.number !== number) destroyed.push(`column ${name}.${column} ${kept ? "was dropped and created again" : "is gone"}`);
    }
  }
  return destroyed;
}

/** Says in what the rewritten migration falls short of the original, and what it takes away from the schema before. */
export function compareSchemas({ before, original, rewritten }: { before: Schema; original: Schema; rewritten: Schema }): SchemaDifferences {
  const found: SchemaDifferences = { missing: [], loosened: [], destroyed: destroyedBy(before, rewritten) };
  for (const [name, wanted] of Object.entries(original)) {
    const was = before[name];
    const got = rewritten[name];
    if (got === undefined) {
      if (was === undefined) found.missing.push(`table ${name} was not created`);
      continue;
    }
    compareColumns(name, was ?? EMPTY, wanted, got, found);
    compareParts(name, was ?? EMPTY, wanted, got, found);
  }
  return found;
}
