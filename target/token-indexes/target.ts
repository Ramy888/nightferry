import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { noBrokenLink, noInvalidIndex, seededRowsRemain } from "../agree.ts";
import { TableName } from "../tables.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

export const tokenIndexes: Target = {
  name: "token-indexes",
  migrations: "target/token-indexes/migrations",
  before: "20250710000000_base",
  migration: "20250710022434_add-index-for-access-token",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    noInvalidIndex(TableName.IdentityAccessToken),
    seededRowsRemain(TableName.IdentityAccessToken, "token"),
    noBrokenLink(TableName.IdentityAccessToken, "identityId", TableName.Identity),
    {
      name: "an access token has a client secret exactly when its identity logged in with one",
      sql: `SELECT count(*)::int AS n
            FROM "${TableName.IdentityAccessToken}"
            WHERE ("authMethod" = 'universal-auth') <> ("identityUAClientSecretId" IS NOT NULL)`,
    },
  ],
};
