import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { idSql } from "../seeding.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

export const tokenAuthMethod: Target = {
  name: "token-auth-method",
  migrations: "target/token-auth-method/migrations",
  before: "20241014000000_base",
  migration: "20241014084900_identity-multiple-auth-methods",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    {
      name: "every access token has the auth method of its identity",
      sql: `SELECT count(*)::int AS n
            FROM "identity_access_tokens" AS token
            JOIN "identities" AS identity ON identity."id" = token."identityId"
            WHERE token."authMethod" IS NULL OR token."authMethod" IS DISTINCT FROM identity."authMethod"`,
    },
    {
      // The first 1,000 are in every seed the judge makes.
      name: "the first 1,000 seeded access tokens are still there",
      sql: `SELECT count(*)::int AS n
            FROM generate_series(1, 1000) AS g
            LEFT JOIN "identity_access_tokens" AS token ON token."id" = ${idSql("token", "g")}::text
            WHERE token."id" IS NULL`,
    },
  ],
};
