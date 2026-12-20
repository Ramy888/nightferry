import type { WriteStatement } from "../src/rehearsal/writers.ts";
import type { Row } from "./statements.ts";

/** The update Knex sends for a DAL that filters by an object and counts the version up with `increment`. */
export function updateVersioned(name: string, table: string, set: (n: number) => Row, filter: (n: number) => Row): WriteStatement {
  const columns = Object.keys(set(1));
  const step = columns.length + 1;
  const assignments = columns.map((column, i) => `"${column}" = $${i + 1}`).join(", ");
  const conditions = Object.keys(filter(1)).map((column, i) => `"${column}" = $${step + i + 1}`).join(" and ");
  return {
    name,
    sql: `update "${table}" set ${assignments}, "version" = "version" + $${step} where ${conditions} returning *`,
    params: (n) => [...Object.values(set(n)), 1, ...Object.values(filter(n))],
  };
}
