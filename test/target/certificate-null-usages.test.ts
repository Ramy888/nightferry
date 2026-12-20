import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { certificateNullUsages } from "../../target/certificate-null-usages/target.ts";
import { IMPORTED_COLUMNS, insert, revoke, updateByFilter } from "./certificate-queries.ts";
import { sliceChecks } from "./slice-contract.ts";

const PARSED = [...IMPORTED_COLUMNS, "subjectDomainComponents", "keyAlgorithm", "signatureAlgorithm"];

const queries = (db: Knex) => [
  insert(db, "certificates", [...PARSED, "caId", "caCertId", "certificateTemplateId"]),
  revoke(db),
  insert(db, "certificates", [...PARSED, "applicationId"]),
  updateByFilter(db, "certificates", ["applicationId"]),
];

describe("certificate-null-usages", () => {
  const { prepare, cleanUp, checks } = sliceChecks(certificateNullUsages, {
    rows: 1000,
    oldQueries: queries,
    newQueries: queries,
    shapes: [
      {
        name: "broken, missing and empty usages",
        sql: `SELECT count(*) FILTER (WHERE array_position("extendedKeyUsages", NULL::text) IS NOT NULL)::int AS broken,
                     count(*) FILTER (WHERE "extendedKeyUsages" = ARRAY[NULL]::text[])::int AS nothing_else,
                     count(*) FILTER (WHERE "extendedKeyUsages" IS NULL)::int AS missing,
                     count(*) FILTER (WHERE "extendedKeyUsages" = '{}')::int AS empty
              FROM certificates`,
        row: { broken: 50, nothing_else: 17, missing: 50, empty: 50 },
      },
      {
        name: "broken usages only in imported certificates",
        sql: `SELECT count(*)::int AS imported,
                     count(*) FILTER (WHERE array_position("extendedKeyUsages", NULL::text) IS NOT NULL)::int AS broken
              FROM certificates WHERE "caId" IS NULL`,
        row: { imported: 100, broken: 50 },
      },
    ],
    nonsense: {
      "usages that still have an empty element": `UPDATE certificates SET "extendedKeyUsages" = ARRAY['serverAuth', NULL] WHERE "commonName" = 'api-4.example.com'`,
      "usages that were thrown away with the empty element": `UPDATE certificates SET "extendedKeyUsages" = '{}' WHERE "commonName" = 'api-44.example.com'`,
      "an empty list that became missing": `UPDATE certificates SET "extendedKeyUsages" = NULL WHERE "extendedKeyUsages" = '{}'`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
