import { fill, idSql, insertRows } from "../seeding.ts";
import { TableName } from "../tables.ts";
import { IDENTITIES } from "../token-auth-method/seed.ts";

const OWNER = `(g % ${IDENTITIES} + 1)`;

// Identities with an odd number log in with a client secret, the others with Kubernetes.
const WITH_SECRET = `${OWNER} % 2 = 1`;

const TOKENS = insertRows(TableName.IdentityAccessToken, {
  id: idSql("token", "g"),
  identityId: idSql("identity", OWNER),
  identityUAClientSecretId: `CASE WHEN ${WITH_SECRET} THEN ${idSql("clientSecret", OWNER)} END`,
  authMethod: `CASE WHEN ${WITH_SECRET} THEN 'universal-auth' ELSE 'kubernetes-auth' END`,
  accessTokenNumUses: "g % 40",
  createdAt: "now() - g % 20 * INTERVAL '1 day'",
});

/** Fills the slice with `rows` access tokens of 100 identities, every second one issued for a client secret. */
export const seed = (url: string, rows: number): Promise<void> =>
  fill(url, [
    [insertRows(TableName.Identity, { id: idSql("identity", "g"), name: "'machine-' || g" }), IDENTITIES],
    [insertRows(TableName.IdentityUaClientSecret, { id: idSql("clientSecret", "g") }), IDENTITIES],
    [TOKENS, rows],
  ]);
