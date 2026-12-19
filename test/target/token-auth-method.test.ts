import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { tokenAuthMethod } from "../../target/token-auth-method/target.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";

const TOKENS = "identity_access_tokens";
const LOGIN = filled(
  ...["identityId", "isAccessTokenRevoked", "identityUAClientSecretId", "accessTokenTTL", "accessTokenMaxTTL"],
  ...["accessTokenNumUses", "accessTokenNumUsesLimit"],
);

const updates = (db: Knex) =>
  ["accessTokenLastRenewedAt", "isAccessTokenRevoked"].map((column) => on(db, TOKENS).where({ id: 1 }).update(filled(column)));

describe("token-auth-method", () => {
  const { prepare, cleanUp, checks } = sliceChecks(tokenAuthMethod, {
    rows: 1000,
    oldQueries: (db) => [on(db, TOKENS).insert(LOGIN), ...updates(db)],
    newQueries: (db) => [on(db, TOKENS).insert({ ...LOGIN, authMethod: 1 }), ...updates(db)],
    shapes: [
      {
        name: "tokens only for identities with an auth method",
        sql: `SELECT count(*)::int AS tokens, count(DISTINCT i.id)::int AS identities,
                     count(*) FILTER (WHERE i."authMethod" IS NULL)::int AS without,
                     count(*) FILTER (WHERE i."authMethod" = 'universal-auth')::int AS universal,
                     count(t."identityUAClientSecretId")::int AS with_secret
              FROM identity_access_tokens t JOIN identities i ON i.id = t."identityId"`,
        row: { tokens: 1000, identities: 100, without: 0, universal: 500, with_secret: 500 },
      },
      {
        name: "identities without an auth method, which have no tokens",
        sql: `SELECT count(*)::int AS identities, count(t.id)::int AS tokens
              FROM identities i LEFT JOIN identity_access_tokens t ON t."identityId" = i.id WHERE i."authMethod" IS NULL`,
        row: { identities: 10, tokens: 0 },
      },
    ],
    nonsense: {
      "one auth method for all": `UPDATE identity_access_tokens SET "authMethod" = 'universal-auth'`,
      "deleted tokens": `DELETE FROM identity_access_tokens WHERE "authMethod" = 'kubernetes-auth'`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
