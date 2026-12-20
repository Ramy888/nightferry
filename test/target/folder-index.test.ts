import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { folderIndex } from "../../target/folder-index/target.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";

const queries = (db: Knex) => [
  on(db, "secret_folders").insert(filled("name", "envId", "version", "parentId", "description")),
  on(db, "secret_folders")
    .where(filled("envId", "id", "parentId", "isReserved"))
    .update(filled("name", "description"))
    .increment("version", 1),
];

describe("folder-index", () => {
  const { prepare, cleanUp, checks } = sliceChecks(folderIndex, {
    rows: 1000,
    oldQueries: queries,
    newQueries: queries,
    shapes: [
      {
        name: "a tree of folders in every environment",
        sql: `SELECT count(*)::int AS folders, count(DISTINCT f."envId")::int AS environments,
                     count(*) FILTER (WHERE f."parentId" IS NULL)::int AS roots, count(DISTINCT p.id)::int AS parents,
                     count(*) FILTER (WHERE p."envId" <> f."envId")::int AS misplaced
              FROM secret_folders f LEFT JOIN secret_folders p ON p.id = f."parentId"`,
        row: { folders: 1000, environments: 50, roots: 50, parents: 150, misplaced: 0 },
      },
    ],
    nonsense: {
      "an index whose build failed": `UPDATE pg_index SET indisvalid = false WHERE indrelid = 'secret_folders'::regclass AND NOT indisprimary`,
      "folders in a folder that does not exist": `UPDATE secret_folders SET "parentId" = gen_random_uuid() WHERE "parentId" IS NOT NULL`,
      "folders moved to another environment": `UPDATE secret_folders SET "envId" = gen_random_uuid() WHERE "parentId" IS NULL`,
      "deleted folders": `DELETE FROM secret_folders WHERE name = 'service-19'`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
