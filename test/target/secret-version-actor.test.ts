import { afterAll, beforeAll, describe, it } from "vitest";
import { secretVersionActor } from "../../target/secret-version-actor/target.ts";
import { CREATED, insertVersion, secretQueries, secretShapes } from "./secret-version-shapes.ts";
import { filled, sliceChecks } from "./slice-contract.ts";

describe("secret-version-actor", () => {
  const { prepare, cleanUp, checks } = sliceChecks(secretVersionActor, {
    rows: 1000,
    oldQueries: (db) => secretQueries(db),
    newQueries: (db) => [
      ...secretQueries(db, filled("userActorId", "actorType")),
      insertVersion(db, { ...CREATED, ...filled("identityActorId", "actorType") }),
    ],
    shapes: secretShapes,
    nonsense: {
      "new versions written by users that do not exist": `UPDATE secret_versions_v2 SET "userActorId" = gen_random_uuid() WHERE "userActorId" IS NOT NULL`,
      "new versions written by identities that do not exist": `UPDATE secret_versions_v2 SET "identityActorId" = gen_random_uuid() WHERE "identityActorId" IS NOT NULL`,
      "old versions given to a user": `UPDATE secret_versions_v2 SET "userActorId" = (SELECT id FROM users LIMIT 1) WHERE "actorType" IS NULL`,
      "old versions given to the platform": `UPDATE secret_versions_v2 SET "actorType" = 'platform' WHERE "actorType" IS NULL`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
