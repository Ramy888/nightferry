import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { noBrokenLink, noInvalidIndex, seededRowsRemain } from "../agree.ts";
import { TableName } from "../secret-tables.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

export const folderIndex: Target = {
  name: "folder-index",
  migrations: "target/folder-index/migrations",
  before: "20250319000000_base",
  migration: "20250319134021_recursive-folder-index",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    noInvalidIndex(TableName.SecretFolder),
    seededRowsRemain(TableName.SecretFolder, "folder"),
    noBrokenLink(TableName.SecretFolder, "parentId", TableName.SecretFolder),
    {
      name: "every folder is in the environment of its parent",
      sql: `SELECT count(*)::int AS n
            FROM "${TableName.SecretFolder}" AS folder
            JOIN "${TableName.SecretFolder}" AS parent ON parent."id" = folder."parentId"
            WHERE folder."envId" <> parent."envId"`,
    },
  ],
};
