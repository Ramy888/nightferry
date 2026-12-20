import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { secretIndexes } from "../../target/secret-indexes/target.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";

const UPDATED = filled(
  ...["type", "secretCommentCiphertext", "secretCommentTag", "secretCommentIV", "secretValueIV", "secretValueTag"],
  ...["secretValueCiphertext", "skipMultilineEncoding", "secretBlindIndex"],
);
const CREATED = {
  ...UPDATED,
  ...filled("version", "userId", "folderId", "secretKeyCiphertext", "secretKeyIV", "secretKeyTag", "algorithm", "keyEncoding"),
};

const queries = (db: Knex) => [
  on(db, "secrets").insert([CREATED]),
  on(db, "secrets").where({ id: 1, folderId: 1 }).update(UPDATED).increment("version", 1),
];

describe("secret-indexes", () => {
  const { prepare, cleanUp, checks } = sliceChecks(secretIndexes, {
    rows: 1000,
    oldQueries: queries,
    newQueries: queries,
    shapes: [
      {
        name: "shared secrets, and personal ones beside the shared secret they replace",
        sql: `SELECT count(*)::int AS secrets, count(DISTINCT s."folderId")::int AS folders, count(s."userId")::int AS with_user,
                     count(shared.id)::int AS beside_shared
              FROM secrets s
              LEFT JOIN secrets shared ON s.type = 'personal' AND shared.type = 'shared'
                AND shared."folderId" = s."folderId" AND shared."secretBlindIndex" = s."secretBlindIndex"`,
        row: { secrets: 1000, folders: 49, with_user: 100, beside_shared: 100 },
      },
    ],
    nonsense: {
      "an index whose build failed": `UPDATE pg_index SET indisvalid = false WHERE indrelid = 'secrets'::regclass AND NOT indisprimary`,
      "secrets in folders that do not exist": `UPDATE secrets SET "folderId" = gen_random_uuid()`,
      "personal secrets without their user": `UPDATE secrets SET "userId" = NULL`,
      "deleted secrets": `DELETE FROM secrets WHERE type = 'personal'`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
