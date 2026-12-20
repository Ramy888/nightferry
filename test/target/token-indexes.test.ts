import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { tokenIndexes } from "../../target/token-indexes/target.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";

const TOKENS = "identity_access_tokens";

const queries = (db: Knex) => [
  on(db, TOKENS).insert(
    filled(
      ...["identityId", "isAccessTokenRevoked", "identityUAClientSecretId", "accessTokenNumUses", "accessTokenNumUsesLimit"],
      ...["accessTokenPeriod", "authMethod", "accessTokenTTL", "accessTokenMaxTTL"],
    ),
  ),
  ...["accessTokenLastRenewedAt", "isAccessTokenRevoked"].map((column) => on(db, TOKENS).where({ id: 1 }).update(filled(column))),
];

describe("token-indexes", () => {
  const { prepare, cleanUp, checks } = sliceChecks(tokenIndexes, {
    rows: 1000,
    oldQueries: queries,
    newQueries: queries,
    shapes: [
      {
        name: "tokens of many identities, half of them issued for a client secret",
        sql: `SELECT count(*)::int AS tokens, count(DISTINCT "identityId")::int AS identities,
                     count("identityUAClientSecretId")::int AS with_secret, count(DISTINCT "identityUAClientSecretId")::int AS secrets
              FROM identity_access_tokens`,
        row: { tokens: 1000, identities: 100, with_secret: 500, secrets: 50 },
      },
    ],
    nonsense: {
      "an index whose build failed": `UPDATE pg_index SET indisvalid = false WHERE indrelid = 'identity_access_tokens'::regclass AND NOT indisprimary`,
      "tokens of identities that do not exist": `UPDATE identity_access_tokens SET "identityId" = gen_random_uuid()`,
      "tokens that lost their client secret": `UPDATE identity_access_tokens SET "identityUAClientSecretId" = NULL`,
      "deleted tokens": `DELETE FROM identity_access_tokens WHERE "accessTokenNumUses" = 7`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
