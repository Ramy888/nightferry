import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { idOf } from "../seeding.ts";
import { insertInto } from "../statements.ts";
import { TableName } from "../tables.ts";
import { IDENTITIES } from "../token-auth-method/seed.ts";
import { oldWriters as earlierWriters } from "../token-auth-method/writers.ts";

const THIRTY_DAYS = 2_592_000;

/** The number of an identity that logs in with a client secret. */
const withSecret = (n: number): number => 2 * (n % (IDENTITIES / 2)) + 1;

export const oldWriters: WriteStatement[] = [
  // identity-ua-service.ts, login (identityAccessTokenDAL.create).
  insertInto("login", TableName.IdentityAccessToken, (n) => ({
    identityId: idOf("identity", withSecret(n)),
    identityUAClientSecretId: idOf("clientSecret", withSecret(n)),
    authMethod: "universal-auth",
    isAccessTokenRevoked: false,
    ...{ accessTokenNumUses: 0, accessTokenNumUsesLimit: 0, accessTokenPeriod: 0 },
    ...{ accessTokenTTL: THIRTY_DAYS, accessTokenMaxTTL: THIRTY_DAYS },
  })),
  // identity-access-token-service.ts, renewAccessToken and revokeAccessToken (identityAccessTokenDAL.updateById): the same SQL
  // as nine months earlier.
  ...earlierWriters.filter(({ name }) => name !== "login"),
];

// The release that brings the migration changes nothing else.
export const newWriters: WriteStatement[] = oldWriters;
