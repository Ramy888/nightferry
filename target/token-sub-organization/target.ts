import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { noBrokenLink, seededRowsRemain } from "../agree.ts";
import { TableName } from "../tables.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

export const tokenSubOrganization: Target = {
  name: "token-sub-organization",
  migrations: "target/token-sub-organization/migrations",
  before: "20251127000000_base",
  migration: "20251127192155_adds-sub-organization-id-to-identity-access-tokens",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    noBrokenLink(TableName.IdentityAccessToken, "subOrganizationId", TableName.Organization),
    seededRowsRemain(TableName.IdentityAccessToken, "token"),
    {
      // The running release fills `scopeOrgId`, also with root organizations, so copying it would be wrong.
      name: "no access token of the running release has a sub-organization",
      sql: `SELECT count(*)::int AS n
            FROM "${TableName.IdentityAccessToken}"
            WHERE "scopeOrgId" IS NOT NULL AND "subOrganizationId" IS NOT NULL`,
    },
  ],
};
