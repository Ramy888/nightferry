import { fill, idSql } from "../seeding.ts";
import { TableName } from "../tables.ts";

/** The identities with an auth method, numbered from 1. Only they have tokens. */
export const IDENTITIES = 100;
const UNCONFIGURED = 10;

/** The number of the identity that owns token number `g`. */
const OWNER = `(g % ${IDENTITIES} + 1)`;

// Every odd identity logs in with a client secret; those after the first 100 were never configured.
const AUTH_METHOD = `CASE WHEN g > ${IDENTITIES} THEN NULL WHEN g % 2 = 1 THEN 'universal-auth' ELSE 'kubernetes-auth' END`;

/** Fills the slice with `rows` access tokens, spread evenly over 100 identities, and ten identities without any. */
export const seed = (url: string, rows: number): Promise<void> =>
  fill(url, [
    [
      `INSERT INTO "${TableName.Identity}" ("id", "name", "authMethod")
       SELECT ${idSql("identity", "g")}, 'machine-' || g, ${AUTH_METHOD} FROM generate_series(1, $1::int) AS g`,
      IDENTITIES + UNCONFIGURED,
    ],
    [
      `INSERT INTO "${TableName.IdentityUaClientSecret}" ("id")
       SELECT ${idSql("clientSecret", "g")} FROM generate_series(1, $1::int, 2) AS g`,
      IDENTITIES,
    ],
    [
      `INSERT INTO "${TableName.IdentityAccessToken}"
         ("id", "identityId", "identityUAClientSecretId", "accessTokenNumUses", "createdAt", "accessTokenLastRenewedAt")
       SELECT ${idSql("token", "g")}, ${idSql("identity", OWNER)},
              CASE WHEN ${OWNER} % 2 = 1 THEN ${idSql("clientSecret", OWNER)} END,
              g % 40, now() - g % 20 * INTERVAL '1 day', CASE WHEN g % 4 = 0 THEN now() - g % 20 * INTERVAL '1 hour' END
       FROM generate_series(1, $1::int) AS g`,
      rows,
    ],
  ]);
