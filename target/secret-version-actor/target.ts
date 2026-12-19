import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { noBrokenLink } from "../agree.ts";
import { idSql } from "../seeding.ts";
import { TableName } from "../tables.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

export const secretVersionActor: Target = {
  name: "secret-version-actor",
  migrations: "target/secret-version-actor/migrations",
  before: "20250305000000_base",
  migration: "20250305131152_add-actor-id-to-secret-versions-v2",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    noBrokenLink(TableName.SecretVersionV2, "userActorId", TableName.Users),
    noBrokenLink(TableName.SecretVersionV2, "identityActorId", TableName.Identity),
    {
      // Nobody recorded who wrote them, so any actor would be made up. No writer touches them.
      name: "no secret version from before the migration names an actor",
      sql: `SELECT count(*)::int AS n
            FROM generate_series(1, ${DEFAULT_ROWS}) AS g
            JOIN "${TableName.SecretVersionV2}" AS v ON v."id" = ${idSql("version", "g")}
            WHERE num_nonnulls(v."userActorId", v."identityActorId", v."actorType") > 0`,
    },
  ],
};
