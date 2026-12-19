import type { Client } from "pg";
import type { WriteStatement } from "../rehearsal/writers.ts";
import { explain, writerName } from "./decide.ts";
import { sqlstateOf } from "./failures.ts";

const INSERT = /^insert into "[^"]+" \(([^)]*)\) values \(([^)]*)\)/;
const ASSIGNMENT = /"([^"]+)" = \$(\d+)/g;
// Far past what the writers reach, so their own writes do not repeat these values.
const ATTEMPT = 1_000_003;

/** Columns that are given a bound value, with the position of that value. */
function boundColumns(sql: string): [column: string, position: number][] {
  const insert = INSERT.exec(sql);
  if (insert) {
    const values = insert[2]!.split(", ");
    return insert[1]!.split(", ").map((column, i) => [column.replaceAll('"', ""), Number(values[i]!.slice(1))]);
  }
  const assignments = sql.slice(sql.indexOf(" set "), sql.indexOf(" where "));
  return [...assignments.matchAll(ASSIGNMENT)].map(([, column, position]) => [column!, Number(position)]);
}

/** One form for a bound value and the value node-postgres reads back: dates, arrays and JSON alike. */
const asText = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));

async function lostBy(client: Client, { name, sql, params }: WriteStatement): Promise<string[]> {
  const values = params?.(ATTEMPT) ?? [];
  const returning = sql.endsWith(" returning *") ? sql : `${sql} returning *`;
  try {
    const { rows } = await client.query<Record<string, unknown>>(returning, values);
    const [row] = rows;
    if (row === undefined) return [`${writerName(name)} raised no error but changed no row`];
    return boundColumns(sql)
      .map(([column, position]) => ({ column, sent: asText(values[position - 1]), stored: asText(row[column]) }))
      .filter(({ sent, stored }) => sent !== stored)
      .map(({ column, sent, stored }) => `${writerName(name)} wrote ${sent} to ${column}, but ${stored} was stored`);
  } catch (error) {
    const sqlstate = sqlstateOf(error);
    if (sqlstate === undefined) throw error;
    return [`${writerName(name)} failed with ${explain(sqlstate)} when it was sent once more`];
  }
}

/**
 * Sends each statement once, in order, and reads back what it stored. A trigger can swallow or overwrite a write without
 * an error, for example one that keeps two columns equal by always copying the old one over the new one.
 */
export async function findLostWrites(client: Client, statements: WriteStatement[]): Promise<string[]> {
  const lost: string[] = [];
  for (const statement of statements) lost.push(...(await lostBy(client, statement)));
  return lost;
}
