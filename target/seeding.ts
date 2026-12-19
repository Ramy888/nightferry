import { createHash } from "node:crypto";
import { close, connect } from "../src/rehearsal/db.ts";

/** The id a seed gives row number `n` of a kind: its md5 as a uuid, so a writer names a row without a lookup. */
export const idOf = (kind: string, n: number): string =>
  createHash("md5")
    .update(`${kind}-${n}`)
    .digest("hex")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");

/** The same id as SQL, for a column of numbers. */
export const idSql = (kind: string, expression: string): string => `(md5('${kind}-' || (${expression}))::uuid)`;

/** The insert of `$1` rows into a table, with the SQL that fills each column of row number `g`. */
export const insertRows = (table: string, values: Record<string, string>): string =>
  `INSERT INTO "${table}" (${Object.keys(values).map((column) => `"${column}"`).join(", ")})
   SELECT ${Object.values(values).join(", ")} FROM generate_series(1, $1::int) AS g`;

/** Runs the statements of a seed in one transaction; `$1` in each is its number of rows. */
export async function fill(url: string, statements: [sql: string, rows: number][]): Promise<void> {
  if (statements.some(([, rows]) => !Number.isInteger(rows) || rows < 0)) {
    throw new RangeError("rows must be a non-negative integer");
  }
  const client = await connect(url);
  try {
    await client.query("BEGIN");
    for (const [sql, rows] of statements) await client.query(sql, [rows]);
    await client.query("COMMIT");
    await client.query("VACUUM ANALYZE");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await close(client);
  }
}
