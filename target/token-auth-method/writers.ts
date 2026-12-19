import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { idOf } from "../seeding.ts";
import { insertInto, updateById, type Row } from "../statements.ts";
import { TableName } from "../tables.ts";
import { IDENTITIES } from "./seed.ts";

const POOL = IDENTITIES / 2;
const THIRTY_DAYS = 2_592_000;

// Tokens with an even number belong to identities that log in with a client secret, so the migration keeps them.
const renewed = (n: number): string => idOf("token", 2 * (n % POOL) + 2);
const revoked = (n: number): string => idOf("token", 2 * (n % POOL) + 2 + IDENTITIES);

function login(n: number): Row {
  const identity = 2 * (n % POOL) + 1;
  return {
    identityId: idOf("identity", identity),
    isAccessTokenRevoked: false,
    identityUAClientSecretId: idOf("clientSecret", identity),
    accessTokenTTL: THIRTY_DAYS,
    accessTokenMaxTTL: THIRTY_DAYS,
    accessTokenNumUses: 0,
    accessTokenNumUsesLimit: 0,
  };
}

// identity-access-token-service.ts, renewAccessToken and revokeAccessToken (identityAccessTokenDAL.updateById), the same in
// both releases.
const updates: WriteStatement[] = [
  updateById("renew-token", TableName.IdentityAccessToken, () => ({ accessTokenLastRenewedAt: new Date() }), renewed),
  updateById("revoke-token", TableName.IdentityAccessToken, () => ({ isAccessTokenRevoked: true }), revoked),
];

export const oldWriters: WriteStatement[] = [
  // identity-ua-service.ts, login (identityAccessTokenDAL.create).
  insertInto("login", TableName.IdentityAccessToken, login),
  ...updates,
];

export const newWriters: WriteStatement[] = [
  // identity-ua-service.ts, login (identityAccessTokenDAL.create), without `accessTokenPeriod` and `subOrganizationId`, which
  // later migrations add.
  insertInto("login", TableName.IdentityAccessToken, (n) => ({ ...login(n), authMethod: "universal-auth" })),
  ...updates,
];
