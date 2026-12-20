import type { Target } from "../../src/judge/target.ts";
import { noInvalidIndex, seededRowsRemain } from "../agree.ts";
import { idSql } from "../seeding.ts";
import { TableName } from "../tables.ts";
import { EMAIL, GHOST, seed, SEEDED_BEFORE, TWIN, USERNAME } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

// The running release may add capitals while the migration runs and after it, so only who was there before is asked about.
const SEEDED_PEOPLE = `NOT person."isGhost" AND person."createdAt" < '${SEEDED_BEFORE}'`;

export const userEmailCase: Target = {
  name: "user-email-case",
  migrations: "target/user-email-case/migrations",
  before: "20250430000000_base",
  migration: "20250430174352_email-case-change",
  seed,
  // With a million users upstream's last update does not finish within the judge's five minutes: see the README.
  rows: 100_000,
  oldWriters,
  newWriters,
  agree: [
    noInvalidIndex(TableName.Users),
    seededRowsRemain(TableName.Users, "user"),
    {
      name: "every user from before the migration has a lower-case email",
      sql: `SELECT count(*)::int AS n
            FROM "${TableName.Users}" AS person
            WHERE ${SEEDED_PEOPLE} AND person."email" <> lower(person."email")`,
    },
    {
      name: "every user from before the migration has a lower-case username, unless another user has it in another case",
      sql: `SELECT count(*)::int AS n
            FROM "${TableName.Users}" AS person
            WHERE ${SEEDED_PEOPLE} AND person."username" <> lower(person."username")
              AND NOT EXISTS (
                SELECT FROM "${TableName.Users}" AS twin
                WHERE lower(twin."username") = lower(person."username") AND twin."id" <> person."id"
              )`,
    },
    {
      name: "the first 1,000 seeded users kept their email and username, apart from the case the migration changes",
      sql: `SELECT count(*)::int AS n
            FROM generate_series(1, 1000) AS g
            JOIN "${TableName.Users}" AS person ON person."id" = ${idSql("user", "g")}
            WHERE person."email" IS DISTINCT FROM (CASE WHEN ${GHOST} THEN ${EMAIL} ELSE lower(${EMAIL}) END)
              OR person."username" IS DISTINCT FROM (CASE WHEN ${GHOST} OR ${TWIN} THEN ${USERNAME} ELSE lower(${USERNAME}) END)`,
    },
  ],
};
