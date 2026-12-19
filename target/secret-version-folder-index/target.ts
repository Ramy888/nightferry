import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { noInvalidIndex, seededRowsRemain } from "../agree.ts";
import { TableName } from "../tables.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

export const secretVersionFolderIndex: Target = {
  name: "secret-version-folder-index",
  migrations: "target/secret-version-folder-index/migrations",
  before: "20241213000000_base",
  migration: "20241213122320_add-index-for-secret-version-v2-folder",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    noInvalidIndex(TableName.SecretVersionV2),
    seededRowsRemain(TableName.SecretVersionV2, "version"),
    {
      name: "every secret version is in the folder of its secret",
      sql: `SELECT count(*)::int AS n
            FROM "${TableName.SecretVersionV2}" AS v
            JOIN "${TableName.SecretV2}" AS secret ON secret."id" = v."secretId"
            WHERE v."folderId" IS DISTINCT FROM secret."folderId"`,
    },
  ],
};
