import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { idSql } from "../seeding.ts";
import { seed, VERSIONS } from "./seed.ts";
import { newWriters, oldWriters, POOL } from "./writers.ts";

export const secretVersionRedaction: Target = {
  name: "secret-version-redaction",
  migrations: "target/secret-version-redaction/migrations",
  before: "20260205000000_base",
  migration: "20260205204147_redact-secret-version-values",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    {
      name: "a secret version is marked redacted exactly when it says when and by whom",
      sql: `SELECT count(*)::int AS n
            FROM "secret_versions_v2"
            WHERE "isRedacted" IS NULL OR "isRedacted" <> ("redactedAt" IS NOT NULL) OR "isRedacted" <> ("redactedByUserId" IS NOT NULL)`,
    },
    {
      // The writers redact the first version of each secret in their pool and no other.
      name: "no secret version from before the migration is redacted or has a parent unless a writer did it",
      sql: `SELECT count(*)::int AS n
            FROM generate_series(1, ${DEFAULT_ROWS}) AS g
            JOIN "secret_versions_v2" AS v ON v."id" = ${idSql("version", "g")}
            WHERE v."parentVersionId" IS NOT NULL
               OR (v."isRedacted" IS DISTINCT FROM false AND NOT (g <= ${POOL * VERSIONS} AND g % ${VERSIONS} = 1))`,
    },
  ],
};
