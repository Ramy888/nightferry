import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { seededRowsRemain } from "../agree.ts";
import { TableName } from "../tables.ts";
import { seed, SEEDED_USAGES } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

export const certificateNullUsages: Target = {
  name: "certificate-null-usages",
  migrations: "target/certificate-null-usages/migrations",
  before: "20260831000000_base",
  migration: "20260831165247_certificates-remove-null-extended-key-usages",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    {
      name: "no certificate has an empty element among its extended key usages",
      sql: `SELECT count(*)::int AS n
            FROM "${TableName.Certificate}"
            WHERE array_position("extendedKeyUsages", NULL::text) IS NOT NULL`,
    },
    {
      // The seed puts the number of a certificate in its name: api-<number>.example.com.
      name: "every certificate keeps its other extended key usages, in their order",
      sql: `SELECT count(*)::int AS n
            FROM (
              SELECT "extendedKeyUsages" AS stored, split_part(split_part("commonName", '.', 1), '-', 2)::int AS g
              FROM "${TableName.Certificate}"
              WHERE "commonName" LIKE 'api-%'
            ) AS seeded
            WHERE stored IS DISTINCT FROM array_remove(${SEEDED_USAGES}, NULL::text)`,
    },
    seededRowsRemain(TableName.Certificate, "certificate"),
  ],
};
