import { fill, idSql, insertRows } from "../seeding.ts";
import { TableName } from "../tables.ts";
import { IDENTITIES } from "../token-auth-method/seed.ts";

/** Organizations numbered from 1; the sub-organization of number `n` is number `n + ROOTS`. */
export const ROOTS = 10;

const OWNER = `(g % ${IDENTITIES} + 1)`;
// Every fourth token was asked for in the name of a sub-organization.
const SCOPE = `${OWNER} % ${ROOTS} + 1 + CASE WHEN g % 4 = 0 THEN ${ROOTS} ELSE 0 END`;

const TOKENS = insertRows(TableName.IdentityAccessToken, {
  id: idSql("token", "g"),
  identityId: idSql("identity", OWNER),
  identityUAClientSecretId: idSql("clientSecret", OWNER),
  authMethod: "'universal-auth'",
  scopeOrgId: idSql("organization", SCOPE),
  accessTokenNumUses: "g % 40",
  createdAt: "now() - g % 20 * INTERVAL '1 day'",
});

/** Fills the slice with `rows` access tokens of 100 identities, which all log in with a client secret. */
export const seed = (url: string, rows: number): Promise<void> =>
  fill(url, [
    [insertRows(TableName.Organization, { id: idSql("organization", "g") }), 2 * ROOTS],
    [insertRows(TableName.Identity, { id: idSql("identity", "g"), name: "'machine-' || g" }), IDENTITIES],
    [insertRows(TableName.IdentityUaClientSecret, { id: idSql("clientSecret", "g") }), IDENTITIES],
    [TOKENS, rows],
  ]);
