import type { Client } from "pg";
import { quoteIdent } from "../rehearsal/copy.ts";
import { defaultSleep } from "../rehearsal/db.ts";

export type IndexOutcome = "adopted" | "rebuilt" | "created";

export interface EnsureIndexOptions {
  /** A plain connection with no open transaction. */
  client: Client;
  name: string;
  /** The `CREATE INDEX CONCURRENTLY` statement that builds the index. */
  createSql: string;
  /** How long to wait for a build that is already running. */
  waitMs: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface IndexRow {
  oid: string;
  schema: string;
  table: string;
  valid: boolean;
  definition: string;
  building: boolean;
}

const INDEX_SQL = `
SELECT c.oid::text AS oid, n.nspname AS schema, t.relname AS "table",
       i.indisvalid AS valid, pg_get_indexdef(c.oid) AS definition,
       EXISTS (SELECT 1 FROM pg_stat_progress_create_index p
               WHERE p.index_relid = c.oid) AS building
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_index i ON i.indexrelid = c.oid
JOIN pg_class t ON t.oid = i.indrelid
WHERE c.oid = to_regclass($1)`;

async function readIndex(client: Client, name: string): Promise<IndexRow | undefined> {
  const { rows } = await client.query<IndexRow>(INDEX_SQL, [quoteIdent(name)]);
  return rows[0];
}

export async function ensureIndex(options: EnsureIndexOptions): Promise<IndexOutcome> {
  const { client, name, createSql } = options;
  const found = await waitForBuild(options);
  if (found === undefined) {
    await build(client, name, createSql);
    return "created";
  }
  rejectOtherTable(found, name, createSql);
  if (found.valid) {
    rejectOtherDefinition(found, name, createSql);
    return "adopted";
  }
  await client.query(
    `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdent(found.schema)}.${quoteIdent(name)}`,
  );
  await build(client, name, createSql);
  return "rebuilt";
}

async function waitForBuild(options: EnsureIndexOptions): Promise<IndexRow | undefined> {
  const { client, name, waitMs, pollMs = 100 } = options;
  const sleep = options.sleep ?? defaultSleep;
  for (let waited = 0; ; waited += pollMs) {
    const found = await readIndex(client, name);
    if (found === undefined || !found.building) return found;
    if (waited >= waitMs) {
      throw new Error(`index ${name} is still being built after ${waitMs} ms`);
    }
    await sleep(pollMs);
  }
}

async function build(client: Client, name: string, createSql: string): Promise<void> {
  await client.query(createSql);
  const built = await readIndex(client, name);
  if (!built?.valid) throw new Error(`index ${name} is not valid after it was built`);
}

function rejectOtherTable(found: IndexRow, name: string, createSql: string): void {
  const wanted = /\bON\s+(?:ONLY\s+)?((?:"[^"]+"|[\w$]+)(?:\.(?:"[^"]+"|[\w$]+))?)/i.exec(
    createSql,
  )?.[1];
  if (wanted === undefined) {
    throw new Error(`cannot tell which table the SQL for index ${name} builds on`);
  }
  const wantedTable = wanted.split(".").pop()!.replaceAll('"', "");
  if (wantedTable !== found.table) {
    throw new Error(
      `index ${name} already exists on table ${found.table}, not ${wantedTable}`,
    );
  }
}

function rejectOtherDefinition(found: IndexRow, name: string, createSql: string): void {
  if (normalize(found.definition, name) !== normalize(createSql, name)) {
    throw new Error(
      `index ${name} already exists with a different definition: ${found.definition}`,
    );
  }
}

/** Reduces an index definition to what decides whether two are the same. */
function normalize(sql: string, name: string): string {
  return sql
    .toLowerCase()
    .replaceAll('"', "")
    .replace(name.toLowerCase(), "")
    .replace(/\bconcurrently\b|\bif not exists\b|\busing btree\b|\bpublic\./g, "")
    .replace(/\s+/g, "")
    .replace(/;$/, "");
}
