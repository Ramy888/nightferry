import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { userEmailCase } from "../../target/user-email-case/target.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";

const queries = (db: Knex) => [
  on(db, "users").insert(filled("authMethods", "username", "email", "isGhost")),
  ...["isEmailVerified", "consecutiveFailedPasswordAttempts"].map((column) => on(db, "users").where({ id: 1 }).update(filled(column))),
];

describe("user-email-case", () => {
  const { prepare, cleanUp, checks } = sliceChecks(userEmailCase, {
    rows: 1000,
    oldQueries: queries,
    newQueries: queries,
    shapes: [
      {
        name: "ghosts, usernames with capitals, pairs that differ only in case and users without an email",
        sql: `SELECT count(*)::int AS users, count(*) FILTER (WHERE "isGhost")::int AS ghosts,
                     count(*) FILTER (WHERE username <> lower(username))::int AS with_capitals,
                     (count(*) - count(DISTINCT lower(username)))::int AS pairs,
                     count(*) FILTER (WHERE email IS NULL)::int AS without_email,
                     count(*) FILTER (WHERE NOT "isEmailVerified")::int AS unverified
              FROM users`,
        row: { users: 1000, ghosts: 10, with_capitals: 290, pairs: 20, without_email: 10, unverified: 100 },
      },
    ],
    nonsense: {
      "an index whose build failed": `UPDATE pg_index SET indisvalid = false WHERE indrelid = 'users'::regclass AND NOT indisprimary`,
      "emails with capitals": `UPDATE users SET email = upper(email) WHERE NOT "isGhost"`,
      "usernames with capitals": `UPDATE users SET username = upper(username) WHERE username LIKE 'user.%'`,
      "ghosts in lower case": `UPDATE users SET username = lower(username), email = lower(email) WHERE "isGhost"`,
      "one of two usernames that differ only in case in lower case": `UPDATE users SET username = lower(username) WHERE username LIKE 'SAM.%'`,
      "emails taken from another user": `UPDATE users SET email = 'user.2@example.com' WHERE email LIKE 'user.%'`,
      "deleted users": `DELETE FROM users WHERE username LIKE 'kim.%'`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
