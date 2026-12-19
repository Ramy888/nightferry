import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Target } from "../../src/judge/target.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { migrateTo } from "../../target/migrate.ts";
import { targets } from "../../target/targets.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, rollBackTo, withClient } from "./support.ts";

export interface Slice {
  rows: number;
  /** What upstream's DAL asks of Knex for each writer, in the writers' order. */
  oldQueries: (db: Knex) => Knex.QueryBuilder[];
  newQueries: (db: Knex) => Knex.QueryBuilder[];
  /** Queries on the seeded base that return one row, and that row. */
  shapes: { name: string; sql: string; row: Record<string, unknown> }[];
  /** Changes to the migrated data, each of which must break at least one agree query. */
  nonsense: Record<string, string>;
}

/** An object with these columns, for a query of which only the SQL matters. */
export const filled = (...columns: string[]): Record<string, number> => Object.fromEntries(columns.map((column) => [column, 1]));

/** A query on a table without the row types other slices declare for it. */
export const on = (db: Knex, table: string): Knex.QueryBuilder => db(table);

async function sendEach(client: Client, writers: WriteStatement[]): Promise<void> {
  for (const n of [1, 2]) {
    for (const { name, sql, params } of writers) {
      expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
    }
  }
}

async function tablesIn(url: string): Promise<string[]> {
  const { rows } = await withClient(url, (client) =>
    client.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'public'"),
  );
  return rows.map(({ tablename }) => tablename).filter((table) => !table.startsWith("knex_"));
}

async function answers(client: Client, { agree }: Target): Promise<Record<string, unknown>> {
  const found: [string, unknown][] = [];
  for (const { name, sql } of agree) found.push([name, (await client.query<{ n: number }>(sql)).rows[0]?.n]);
  return Object.fromEntries(found);
}

/** Registers the tests every slice must pass. They run in order on one database, and hold for a safe rewrite too. */
export function testSlice(target: Target, { rows, oldQueries, newQueries, shapes, nonsense }: Slice): void {
  const database = `${PREFIX}${target.name.replaceAll("-", "_")}`;
  const allAgree = Object.fromEntries(target.agree.map(({ name }) => [name, 0]));
  let url: string;

  beforeAll(async () => {
    url = await freshDatabase(database);
    await migrateTo(url, target.migrations, target.before);
    await target.seed(url, rows);
  });

  afterAll(async () => {
    await dropTargetDatabase(database);
    await dropTargetDatabase(`${database}_empty`);
  });

  // A rewrite may have several files, and may leave a table of its own, such as the progress of a backfill.
  it("migrates an empty database and rolls back, which keeps the tables of the base until it is undone too", async () => {
    const empty = await freshDatabase(`${database}_empty`);
    await migrateTo(empty, target.migrations, target.before);
    const base = await tablesIn(empty);
    await migrateTo(empty, target.migrations, "latest");
    await rollBackTo(empty, target.migrations, target.before);
    expect(await tablesIn(empty)).toEqual(expect.arrayContaining(base));
    await rollBackTo(empty, target.migrations);
    expect((await tablesIn(empty)).filter((table) => base.includes(table))).toEqual([]);
  });

  it("is registered by name", () => expect(targets.get(target.name)).toBe(target));

  it("sends the SQL Knex generates from upstream's DAL calls", async () => {
    const db = knex({ client: "pg" });
    const sqlOf = (queries: Knex.QueryBuilder[]) => queries.map((query) => query.returning("*").toSQL().toNative());
    for (const [writers, queries] of [[target.oldWriters, sqlOf(oldQueries(db))], [target.newWriters, sqlOf(newQueries(db))]] as const) {
      expect(writers.map(({ sql }) => sql)).toEqual(queries.map(({ sql }) => sql));
      expect(writers.map(({ params }) => params!(1).length)).toEqual(queries.map(({ bindings }) => bindings.length));
    }
    await db.destroy();
  });

  it.each(shapes)("seeds $name", async ({ sql, row }) => {
    expect((await withClient(url, (client) => client.query(sql))).rows).toEqual([row]);
  });

  it("refuses to seed a number of rows that is not whole", () => expect(target.seed(url, 1.5)).rejects.toThrow(RangeError));

  it("lets the running release write at the base", () => withClient(url, (client) => sendEach(client, target.oldWriters)));

  it("after the migration the next release writes and every agree query answers 0", async () => {
    await migrateTo(url, target.migrations, "latest");
    await withClient(url, async (client) => {
      expect(await answers(client, target)).toEqual(allAgree);
      await sendEach(client, target.newWriters);
      expect(await answers(client, target)).toEqual(allAgree);
    });
  });

  it.each(Object.entries(nonsense))("notices %s", (_, sql) =>
    withClient(url, async (client) => {
      await client.query("BEGIN");
      // Neither a foreign key nor a trigger of the rewrite may refuse or repair the nonsense.
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(sql);
      expect(await answers(client, target)).not.toEqual(allAgree);
      await client.query("ROLLBACK");
    }),
  );
}
