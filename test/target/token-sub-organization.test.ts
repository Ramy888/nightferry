import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { tokenSubOrganization } from "../../target/token-sub-organization/target.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";

const TOKENS = "identity_access_tokens";
const LOGIN = filled(
  ...["identityId", "isAccessTokenRevoked", "identityUAClientSecretId", "accessTokenNumUses", "accessTokenNumUsesLimit"],
  ...["accessTokenPeriod", "authMethod", "accessTokenTTL", "accessTokenMaxTTL"],
);

const queries = (organization: string) => (db: Knex) => [
  on(db, TOKENS).insert({ ...LOGIN, [organization]: 1 }),
  on(db, TOKENS).where({ id: 1 }).update(filled("accessTokenLastRenewedAt")),
  on(db, TOKENS).where({ id: 1 }).update(filled("isAccessTokenRevoked")),
];

describe("token-sub-organization", () => {
  const { prepare, cleanUp, checks } = sliceChecks(tokenSubOrganization, {
    rows: 1000,
    oldQueries: queries("scopeOrgId"),
    newQueries: queries("subOrganizationId"),
    shapes: [
      {
        name: "tokens scoped to root and to sub-organizations",
        sql: `SELECT count(*)::int AS tokens, count(DISTINCT t."identityId")::int AS identities, count(DISTINCT o.id)::int AS organizations,
                     (SELECT count(*)::int FROM organizations) AS all_organizations
              FROM identity_access_tokens t JOIN organizations o ON o.id = t."scopeOrgId"`,
        row: { tokens: 1000, identities: 100, organizations: 15, all_organizations: 20 },
      },
    ],
    nonsense: {
      "new tokens for organizations that do not exist": `UPDATE identity_access_tokens SET "subOrganizationId" = gen_random_uuid() WHERE "subOrganizationId" IS NOT NULL`,
      "the scope of old tokens taken for a sub-organization": `UPDATE identity_access_tokens SET "subOrganizationId" = "scopeOrgId"`,
      "deleted tokens": `DELETE FROM identity_access_tokens WHERE "accessTokenNumUses" = 7`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
