import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { noBrokenLink, noInvalidIndex, seededRowsRemain } from "../agree.ts";
import { TableName } from "../secret-tables.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

export const secretIndexes: Target = {
  name: "secret-indexes",
  migrations: "target/secret-indexes/migrations",
  before: "20240522000000_base",
  migration: "20240522225402_secrets-index-on-folder-id-user-id",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    noInvalidIndex(TableName.Secret),
    seededRowsRemain(TableName.Secret, "secret"),
    noBrokenLink(TableName.Secret, "folderId", TableName.SecretFolder),
    {
      name: "a secret has a user exactly when it is personal",
      sql: `SELECT count(*)::int AS n FROM "${TableName.Secret}" WHERE ("type" = 'personal') <> ("userId" IS NOT NULL)`,
    },
  ],
};
