import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

export const certificateProject: Target = {
  name: "certificate-project",
  migrations: "target/certificate-project/migrations",
  before: "20250429000000_base",
  migration: "20250429203304_certificates-ca-relation-removal",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    { name: "every certificate has a project", sql: `SELECT count(*)::int AS n FROM "certificates" WHERE "projectId" IS NULL` },
    {
      name: "every certificate is in the project of the authority that issued it",
      sql: `SELECT count(*)::int AS n
            FROM "certificates" AS cert
            JOIN "certificate_authorities" AS ca ON ca."id" = cert."caId"
            WHERE cert."projectId" IS DISTINCT FROM ca."projectId"`,
    },
  ],
};
