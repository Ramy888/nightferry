import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { idOf } from "../seeding.ts";
import { insertInto, type Row } from "../statements.ts";
import { TableName } from "../tables.ts";
import { IDENTITIES } from "../token-auth-method/seed.ts";
import { oldWriters as earlierWriters } from "../token-auth-method/writers.ts";
import { ROOTS } from "./seed.ts";

const LIFETIME_S = 2_592_000;

const identity = (n: number): number => (n % IDENTITIES) + 1;
const rootOrganization = (n: number): number => (identity(n) % ROOTS) + 1;

const token = (n: number): Row => ({
  authMethod: "universal-auth",
  identityId: idOf("identity", identity(n)),
  identityUAClientSecretId: idOf("clientSecret", identity(n)),
  accessTokenPeriod: 0,
  accessTokenTTL: LIFETIME_S,
  accessTokenMaxTTL: LIFETIME_S,
  accessTokenNumUses: 0,
  accessTokenNumUsesLimit: 0,
  isAccessTokenRevoked: false,
});

// identity-access-token-service.ts, renewAccessToken and revokeAccessToken (identityAccessTokenDAL.updateById): the same SQL as
// a year earlier, and the same in both releases.
const updates = earlierWriters.filter(({ name }) => name !== "login");

export const oldWriters: WriteStatement[] = [
  // identity-ua-service.ts, login (identityAccessTokenDAL.create).
  insertInto("login", TableName.IdentityAccessToken, (n) => ({ ...token(n), scopeOrgId: idOf("organization", rootOrganization(n)) })),
  ...updates,
];

export const newWriters: WriteStatement[] = [
  // identity-ua-service.ts, login (identityAccessTokenDAL.create): null unless the login is for a sub-organization.
  insertInto("login", TableName.IdentityAccessToken, (n) => ({
    ...token(n),
    subOrganizationId: n % 2 === 1 ? idOf("organization", rootOrganization(n) + ROOTS) : null,
  })),
  ...updates,
];
