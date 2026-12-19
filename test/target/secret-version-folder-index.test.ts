import { afterAll, beforeAll, describe, it } from "vitest";
import { secretVersionFolderIndex } from "../../target/secret-version-folder-index/target.ts";
import { secretQueries, secretShapes } from "./secret-version-shapes.ts";
import { sliceChecks } from "./slice-contract.ts";

describe("secret-version-folder-index", () => {
  const { prepare, cleanUp, checks } = sliceChecks(secretVersionFolderIndex, {
    rows: 1000,
    oldQueries: (db) => secretQueries(db),
    newQueries: (db) => secretQueries(db),
    shapes: secretShapes,
    nonsense: {
      "an index whose build failed": `UPDATE pg_index SET indisvalid = false WHERE indrelid = 'secret_versions_v2'::regclass AND NOT indisprimary`,
      "versions moved to another folder": `UPDATE secret_versions_v2 SET "folderId" = gen_random_uuid() WHERE version = 2`,
      "deleted versions": `DELETE FROM secret_versions_v2 WHERE version = 1`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
