import { createHash } from "node:crypto";
import { close, connect } from "../src/rehearsal/db.ts";

/** The id a seed gives row number `n` of a kind: the start of its SHA-256 as a uuid, so a writer names a row without a lookup. */
export function idOf(kind: string, n: number): string {
  const hex = createHash("sha256").update(`${kind}-${n}`).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}

/** The same id as SQL, for a column of numbers. */
export const idSql = (kind: string, expression: string): string =>
  `(left(encode(sha256(convert_to('${kind}-' || (${expression}), 'UTF8')), 'hex'), 32)::uuid)`;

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
    for (const [index, [sql, rows]] of statements.entries()) {
      // Without statistics Postgres takes the tables just filled for empty and joins them with a nested loop.
      if (index > 0) await client.query("ANALYZE");
      await client.query(sql, [rows]);
    }
    await client.query("COMMIT");
    await client.query("VACUUM ANALYZE");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await close(client);
  }
}
