import type { WriteStatement } from "../src/rehearsal/writers.ts";

/** Column names and the values bound for them. */
export type Row = Record<string, unknown>;

const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b);

/** The insert Knex sends for a DAL's `create`: it sorts the columns. */
export function insertInto(name: string, table: string, row: (n: number) => Row): WriteStatement {
  const columns = Object.keys(row(1)).sort(byCodeUnit);
  const names = columns.map((column) => `"${column}"`).join(", ");
  const places = columns.map((_, i) => `$${i + 1}`).join(", ");
  return {
    name,
    sql: `insert into "${table}" (${names}) values (${places}) returning *`,
    params: (n) => {
      const values = row(n);
      return columns.map((column) => values[column]);
    },
  };
}

type Update = [name: string, table: string, set: (n: number) => Row, id: (n: number) => string];

function updateWhere(where: (place: string) => string, [name, table, set, id]: Update): WriteStatement {
  const columns = Object.keys(set(1));
  const assignments = columns.map((column, i) => `"${column}" = $${i + 1}`).join(", ");
  return {
    name,
    sql: `update "${table}" set ${assignments} where ${where(`$${columns.length + 1}`)} returning *`,
    params: (n) => [...Object.values(set(n)), id(n)],
  };
}

/** The update Knex sends for a DAL's `updateById`: the columns stay in the order the service gives them. */
export const updateById = (...update: Update): WriteStatement => updateWhere((place) => `"id" = ${place}`, update);

/** The update Knex sends for a DAL's `update({ id }, ...)`, whose filter is a callback and so gets brackets. */
export const updateByFilter = (...update: Update): WriteStatement => updateWhere((place) => `("id" = ${place})`, update);
