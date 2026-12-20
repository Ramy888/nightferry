import { knex } from "knex";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findLostWrites } from "../../src/judge/lost-writes.ts";
import { rehearse } from "../../src/rehearsal/rehearse.ts";
import { migrateTo } from "../../target/migrate.ts";
import { down } from "../../target/user-email-case/migrations/20250430174352_email-case-change.ts";
import { userEmailCase } from "../../target/user-email-case/target.ts";
import { asAdmin, waitUntil } from "../rehearsal/support.ts";
import { adminUrl, dropTargetDatabase, freshDatabase, rollBackTo, urlFor, withClient } from "./support.ts";

const TEMPLATE = "nf_test_target_email_case_tpl";
const DATABASE = "nf_test_target_email_case_online";
const COPY = "nf_test_target_email_case_copy";
// Enough for more than one batch of 2,000 emails, and of usernames.
const ROWS = 10_000;

const { migrations, before, agree, oldWriters, newWriters } = userEmailCase;
const url = urlFor(DATABASE);
const migrate = () => migrateTo(url, migrations, "latest");
const query = async (sql: string, values: unknown[] = []) => (await withClient(url, (client) => client.query(sql, values))).rows;

async function disagreements(database: string): Promise<string[]> {
  return withClient(database, async (client) => {
    const broken: string[] = [];
    for (const { name, sql } of agree) {
      const { rows } = await client.query<{ n: number }>(sql);
      if (rows[0]?.n !== 0) broken.push(name);
    }
    return broken;
  });
}

/** The indexes on users and the views, which say whether the migration cleaned up after itself. */
const leftOvers = () =>
  query(`SELECT relname AS name FROM pg_class
         WHERE relnamespace = 'public'::regnamespace AND (relkind = 'v' OR relname LIKE 'users%idx')
         ORDER BY relname`);

/** The process id of the batch that waits for a lock. */
async function blockedBatch(): Promise<number> {
  let pid: number | undefined;
  await waitUntil("a batch that waits for a lock", async () => {
    const rows = await query(
      `SELECT pid FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'UPDATE "users_%'`,
    );
    pid = rows[0]?.pid;
    return pid !== undefined;
  });
  return pid!;
}

/** Migrates while another session has `sql` in an open transaction, which it commits after `meanwhile`. */
async function migrateDuring(sql: string, meanwhile: (batch: number) => Promise<unknown>): Promise<PromiseSettledResult<void>> {
  const other = new Client({ connectionString: url });
  await other.connect();
  try {
    await other.query("BEGIN");
    expect((await other.query(sql)).rowCount).toBe(1);
    const migration = Promise.allSettled([migrate()]);
    await meanwhile(await blockedBatch());
    await other.query("COMMIT");
    return (await migration)[0];
  } finally {
    await other.end();
  }
}

/** Ends the session of the backfill at a username, when the emails are done and the indexes are there. */
const cutOff = () =>
  migrateDuring("SELECT FROM users WHERE username = 'Ldap.User.30' FOR UPDATE", (batch) => query("SELECT pg_terminate_backend($1)", [batch]));

beforeAll(async () => {
  const template = await freshDatabase(TEMPLATE);
  await migrateTo(template, migrations, before);
  await userEmailCase.seed(template, ROWS);
});

beforeEach(async () => {
  await dropTargetDatabase(DATABASE);
  await asAdmin((client) => client.query(`CREATE DATABASE "${DATABASE}" TEMPLATE "${TEMPLATE}"`));
});

afterAll(async () => {
  for (const name of [COPY, DATABASE, TEMPLATE]) await dropTargetDatabase(name);
});

describe("the online rewrite of user-email-case", () => {
  it("changes only the rows with capitals, in batches, and leaves one new index", async () => {
    const untouched = `SELECT count(*)::int AS n FROM users WHERE "updatedAt" = $1`;
    const [{ stamp }] = await query(`SELECT min("updatedAt")::text AS stamp FROM users`);
    await migrate();

    expect(await disagreements(url)).toEqual([]);
    expect(await query("SELECT id, batches, rows::int AS rows FROM nightferry_backfill ORDER BY id")).toEqual([
      { id: "users_email_lower_case", batches: 2, rows: 2700 },
      { id: "users_username_lower_case", batches: 2, rows: 2500 },
    ]);
    // Of every 1,000 users who are no ghosts 270 have capitals in their email, and the 10 from LDAP only in their username.
    expect(await query(untouched, [stamp])).toEqual([{ n: ROWS - 2800 }]);
    expect(await leftOvers()).toEqual([{ name: "users_lower_username_idx" }]);
  });

  it("fails no write of either release and stores each as it was sent", async () => {
    const result = await rehearse({
      adminUrl: adminUrl(),
      template: TEMPLATE,
      copyName: COPY,
      writers: oldWriters,
      migrate: (copy) => migrateTo(copy, migrations, "latest"),
      baselineMs: 200,
      rowCheck: async (copy) => ({
        lost: await withClient(copy, (client) => findLostWrites(client, [...oldWriters, ...newWriters])),
        broken: await disagreements(copy),
      }),
    });

    expect(result.outcome).toEqual({ status: "completed" });
    expect(result.writerErrors).toEqual({});
    expect(result.rowCheck).toEqual({ lost: [], broken: [] });
  });

  it("finishes on the next run after it was cut off in the usernames, and rebuilds an index that became invalid", async () => {
    expect((await cutOff()).status).toBe("rejected");
    expect(await disagreements(url)).not.toEqual([]);
    expect(await leftOvers()).toEqual([
      { name: "users_email_case_backfill_key_idx" },
      { name: "users_lower_username_idx" },
      { name: "users_username_lower_case" },
    ]);

    await query("UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'users_lower_username_idx'::regclass");
    await migrate();
    expect(await disagreements(url)).toEqual([]);
    expect(await leftOvers()).toEqual([{ name: "users_lower_username_idx" }]);
  });

  it("writes no user again when it was cut off after its last step, before Knex recorded it", async () => {
    const users = `SELECT md5(string_agg(person::text, ',' ORDER BY id)) AS hash FROM users AS person`;
    await migrate();
    const migrated = await query(users);
    await query("DELETE FROM knex_migrations WHERE name LIKE '%email-case-change%'");

    await migrate();
    expect(await query(users)).toEqual(migrated);
    expect(await leftOvers()).toEqual([{ name: "users_lower_username_idx" }]);
  });

  it("cleans up with down after part of a run, and can then start again", async () => {
    await cutOff();
    // Knex does not undo a migration it has not recorded as done.
    const db = knex({ client: "pg", connection: url });
    try {
      await down(db);
    } finally {
      await db.destroy();
    }
    expect(await leftOvers()).toEqual([]);
    expect(await query("SELECT id FROM nightferry_backfill")).toEqual([]);

    await migrate();
    expect(await disagreements(url)).toEqual([]);
    expect(await leftOvers()).toEqual([{ name: "users_lower_username_idx" }]);
  });

  it("leaves a username alone when a sign-up takes its lower case during the batch", async () => {
    // Not one of the first 1,000 users, whose names an agree query knows.
    const signUp = `INSERT INTO users (username, "isGhost") VALUES ('ldap.user.1030', false)`;
    // An index build would wait for the open sign-up, so this run has to find the indexes of an earlier one.
    await cutOff();
    const migration = await migrateDuring(signUp, async () => undefined);

    expect(migration).toEqual({ status: "fulfilled", value: undefined });
    expect(await query("SELECT username FROM users WHERE lower(username) = 'ldap.user.1030' ORDER BY username COLLATE \"C\"")).toEqual([
      { username: "Ldap.User.1030" },
      { username: "ldap.user.1030" },
    ]);
    expect(await disagreements(url)).toEqual([]);
  });

  it("gives up on an error that trying again does not help", async () => {
    await query("ALTER TABLE users ADD CONSTRAINT keeps_capitals CHECK (username <> 'ldap.user.30')");
    await expect(migrate()).rejects.toMatchObject({ code: "23514" });
  });

  it("rolls back to the base without its index, and changes new capitals when it runs again", async () => {
    await migrate();
    await rollBackTo(url, migrations, before);
    expect(await leftOvers()).toEqual([]);

    await query("UPDATE users SET username = 'User.1@Example.com', email = 'User.1@Example.com' WHERE username = 'user.1@example.com'");
    await migrate();
    expect(await disagreements(url)).toEqual([]);
  });
});
