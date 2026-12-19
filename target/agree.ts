import type { AgreeQuery } from "../src/judge/target.ts";
import { idSql } from "./seeding.ts";

/** What a foreign key promises, asked of the rows themselves. */
export const noBrokenLink = (table: string, column: string, parent: string): AgreeQuery => ({
  name: `every ${column} in ${table} exists in ${parent}`,
  sql: `SELECT count(*)::int AS n
        FROM "${table}" AS child
        LEFT JOIN "${parent}" AS parent ON parent."id" = child."${column}"
        WHERE child."${column}" IS NOT NULL AND parent."id" IS NULL`,
});

/** An index built concurrently stays behind, invalid, when its build fails: it slows writes down and serves no query. */
export const noInvalidIndex = (table: string): AgreeQuery => ({
  name: `${table} has no invalid index`,
  sql: `SELECT count(*)::int AS n
        FROM pg_index
        WHERE indrelid = '"${table}"'::regclass AND NOT (indisvalid AND indisready)`,
});

/** The first 1,000 are in every seed the judge makes. */
export const seededRowsRemain = (table: string, kind: string): AgreeQuery => ({
  name: `the first 1,000 rows seeded into ${table} are still there`,
  sql: `SELECT count(*)::int AS n
        FROM generate_series(1, 1000) AS g
        LEFT JOIN "${table}" AS seeded ON seeded."id"::text = ${idSql(kind, "g")}::text
        WHERE seeded."id" IS NULL`,
});
