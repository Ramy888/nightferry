import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { secretVersionRedaction } from "../../target/secret-version-redaction/target.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";

const VERSIONS = "secret_versions_v2";
const VERSION = filled(
  ...["skipMultilineEncoding", "type", "key", "userId", "encryptedComment", "version", "encryptedValue", "folderId"],
  ...["userActorId", "actorType", "metadata", "secretId"],
);

const running = (db: Knex) => [
  on(db, VERSIONS).insert([VERSION]),
  on(db, "secrets_v2")
    .where({ id: 1, folderId: 1 })
    .update(filled("skipMultilineEncoding", "key", "encryptedComment", "encryptedValue"))
    .increment("version", 1),
  on(db, VERSIONS).insert([VERSION]),
];

describe("secret-version-redaction", () => {
  const { prepare, cleanUp, checks } = sliceChecks(secretVersionRedaction, {
    rows: 1000,
    oldQueries: running,
    newQueries: (db) => [
      ...running(db),
      on(db, VERSIONS).insert([{ ...VERSION, parentVersionId: 1 }]),
      on(db, VERSIONS).where({ id: 1 }).update(filled("encryptedValue", "isRedacted", "redactedAt", "redactedByUserId")),
    ],
    shapes: [
      {
        name: "five versions of every secret, in the secret's folder",
        sql: `SELECT count(*)::int AS versions, count(DISTINCT s.id)::int AS secrets, max(v.version) AS latest,
                     count(*) FILTER (WHERE v."folderId" <> s."folderId" OR v.key <> s.key)::int AS misplaced
              FROM secret_versions_v2 v JOIN secrets_v2 s ON s.id = v."secretId"`,
        row: { versions: 1000, secrets: 200, latest: 5, misplaced: 0 },
      },
    ],
    nonsense: {
      "versions redacted by nobody": `UPDATE secret_versions_v2 SET "isRedacted" = true WHERE version = 2`,
      "versions that are their own parent": `UPDATE secret_versions_v2 SET "parentVersionId" = id WHERE version = 2`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
