import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import * as migration from "../../target/user-email-case/migrations/20250430174352_email-case-change.ts";
import { userEmailCase } from "../../target/user-email-case/target.ts";
import { newWriters, oldWriters } from "../../target/user-email-case/writers.ts";
import { idOf } from "../../target/seeding.ts";
import { migrateTo } from "../../target/migrate.ts";
import { sleep, waitUntil } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_target_user_email_case_online";
const ORIGINAL = "nf_test_target_user_email_case_original";
const ROWS = 3000;

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, userEmailCase.migrations, userEmailCase.before);
  await userEmailCase.seed(url, ROWS);
  db = knex({ client: "pg", connection: url });
});
afterEach(() => db.destroy());
afterAll(async () => {
  await dropTargetDatabase(DATABASE);
  await dropTargetDatabase(ORIGINAL);
});

const schema = () => withClient(url, readSchema);

const index = async (): Promise<{ valid: boolean; definition: string } | undefined> => {
  const { rows } = await db.raw<{ rows: { valid: boolean; definition: string }[] }>(
    `SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS definition
     FROM pg_index i WHERE i.indexrelid = to_regclass(?)`,
    [migration.INDEX],
  );
  return rows[0];
};
const built = { valid: true, definition: `CREATE INDEX ${migration.INDEX} ON public.users USING btree (lower((username)::text))` };

const disagreeing = async (): Promise<number[]> => {
  const counts: number[] = [];
  for (const { sql } of userEmailCase.agree) counts.push((await db.raw(sql)).rows[0].n);
  return counts;
};
const agreeing = userEmailCase.agree.map(() => 0);

const users = async () =>
  (await db.raw(`SELECT id, email, username, "isGhost" FROM users ORDER BY id`)).rows as Record<string, unknown>[];

const write = async (client: Client, writers: WriteStatement[], n: number) => {
  for (const { name, sql, params } of writers) {
    expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
  }
};

describe("the email case migration on a running app", () => {
  it("leaves the same schema and users as upstream's migration and destroys nothing", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, "test/judge/originals/user-email-case", userEmailCase.before);
    await userEmailCase.seed(originalUrl, ROWS);
    await migrateTo(originalUrl, "test/judge/originals/user-email-case", "latest");
    const original = await withClient(originalUrl, readSchema);
    const originalUsers = await withClient(
      originalUrl,
      async (client) => (await client.query(`SELECT id, email, username, "isGhost" FROM users ORDER BY id`)).rows,
    );

    await migrateTo(url, userEmailCase.migrations, "latest");

    const rewritten = await schema();
    expect(compareSchemas({ before, original, rewritten })).toEqual({ missing: [], loosened: [], destroyed: [] });
    expect(rewritten.users!.indexes).toEqual(original.users!.indexes);
    expect(await users()).toEqual(originalUsers);
    expect(await disagreeing()).toEqual(agreeing);
  });

  it("keeps ghosts and usernames that differ only in case as they were", async () => {
    await migration.up(db);

    const { rows } = await db.raw(`SELECT username, email FROM users WHERE id = ANY(?::uuid[])`, [
      [10, 11, 100].map((n) => idOf("user", n)),
    ]);
    expect(rows).toEqual(
      expect.arrayContaining([
        { username: "Sam.0@Example.com", email: "sam.0@example.com" },
        { username: "SAM.0@example.com", email: "sam.0@example.com" },
        { username: "sudo-Ghost-100@Example.com", email: "sudo-Ghost-100@Example.com" },
      ]),
    );
    expect(rows).toHaveLength(3);
  });

  it("lets sign-up, verify-email and login go on within 250 ms while it runs", async () => {
    const running = migration.up(db);
    let finished = false;
    const settled = running.finally(() => {
      finished = true;
    });
    await withClient(url, async (client) => {
      await client.query("SET lock_timeout = '250ms'");
      for (let n = 1; !finished || n <= 5; n++) {
        await write(client, n % 2 === 0 ? newWriters : oldWriters, n);
        await sleep(10);
      }
    });
    await settled;

    expect(await index()).toEqual(built);
    expect(await disagreeing()).toEqual(agreeing);
  });

  it("waits out a login that holds a user it must lower, without failing", async () => {
    const held = idOf("user", 1); // User.1@Example.com
    // Built first, because a CONCURRENTLY build rightly waits for the login's transaction.
    await db.raw(`CREATE INDEX ${migration.INDEX} ON users (lower(username))`);
    // A session of its own watches, because pg_stat_activity stays the same within the holder's transaction.
    const outcome = await withClient(url, (holder) =>
      withClient(url, async (watcher) => {
        await holder.query("BEGIN");
        await holder.query(`UPDATE users SET "consecutiveFailedPasswordAttempts" = 0 WHERE id = $1`, [held]);
        const settled = Promise.allSettled([migration.up(db)]);
        try {
          await waitUntil("the migration to wait for the login", async () => {
            const { rowCount } = await watcher.query(
              `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
            );
            return rowCount === 1;
          });
          // Longer than the lock_timeout of `briefly`, so the batch gives up at least once and is tried again.
          await sleep(300);
        } finally {
          await holder.query("COMMIT");
        }
        return (await settled)[0];
      }),
    );

    expect(outcome).toMatchObject({ status: "fulfilled" });
    const { rows } = await db.raw(`SELECT email, username FROM users WHERE id = ?`, [held]);
    expect(rows).toEqual([{ email: "user.1@example.com", username: "user.1@example.com" }]);
    expect(await disagreeing()).toEqual(agreeing);
  });

  it("builds the index without taking a connection from the pool", async () => {
    const single = knex({ client: "pg", connection: url, pool: { min: 0, max: 1 }, acquireConnectionTimeout: 1000 });
    try {
      const outcome = await withClient(url, (holder) =>
        withClient(url, async (watcher) => {
          // A CONCURRENTLY build waits for this transaction to end.
          await holder.query("BEGIN");
          await holder.query(`UPDATE users SET "consecutiveFailedPasswordAttempts" = 0 WHERE id = $1`, [idOf("user", 2)]);
          const settled = Promise.allSettled([migration.up(single)]);
          try {
            await waitUntil("the build to wait for the transaction", async () => {
              const { rowCount } = await watcher.query(
                `SELECT 1 FROM pg_stat_progress_create_index p JOIN pg_class c ON c.oid = p.index_relid
                 WHERE c.relname = $1`,
                [migration.INDEX],
              );
              return rowCount === 1;
            });
            expect((await single.raw("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
          } finally {
            await holder.query("COMMIT");
          }
          return (await settled)[0];
        }),
      );
      expect(outcome).toMatchObject({ status: "fulfilled" });
    } finally {
      await single.destroy();
    }
    expect(await index()).toEqual(built);
    expect(await disagreeing()).toEqual(agreeing);
  });

  it("finishes after an interruption that left the index invalid and some users lowered", async () => {
    await db.raw(`UPDATE users SET email = lower(email), username = lower(username) WHERE username LIKE 'User.1%'`);
    await db.raw(`CREATE INDEX ${migration.INDEX} ON users (lower(username))`);
    await db.raw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${migration.INDEX}'::regclass`);

    await migration.up(db);

    expect(await index()).toEqual(built);
    expect(await disagreeing()).toEqual(agreeing);
  });

  it("adopts the index upstream's migration built and changes nothing when it runs again", async () => {
    await db.raw(`CREATE INDEX IF NOT EXISTS ${migration.INDEX} ON users (LOWER(username))`);
    await migration.up(db);
    expect(await index()).toEqual(built);
    const finished = { schema: await schema(), users: await users() };

    await migration.up(db);

    expect({ schema: await schema(), users: await users() }).toEqual(finished);
  });

  it("refuses an index of the same name with another definition rather than taking it for its own", async () => {
    await db.raw(`CREATE INDEX ${migration.INDEX} ON users (email)`);

    await expect(migration.up(db)).rejects.toThrow(/different definition/);
  });

  it("lowers only the usernames when there is no email", async () => {
    await db.raw(`ALTER TABLE users DROP COLUMN email`);

    await migration.up(db);

    expect(await index()).toEqual(built);
    const { rows } = await db.raw(`SELECT count(*)::int AS n FROM users WHERE username LIKE 'User.%'`);
    expect(rows).toEqual([{ n: 0 }]);
  });

  it("does nothing without the columns it changes", async () => {
    await db.raw(`ALTER TABLE users DROP COLUMN email, DROP COLUMN username`);
    const before = await schema();

    await migration.up(db);
    await migration.down(db);

    expect(await schema()).toEqual(before);
  });

  it("goes back, also when repeated, and both releases write before and after", async () => {
    await migration.up(db);
    await withClient(url, (client) => write(client, oldWriters, 1));

    await migration.down(db);
    await migration.down(db);

    expect(await index()).toBeUndefined();
    await withClient(url, (client) => write(client, oldWriters, 2));
    await migration.up(db);
    await withClient(url, (client) => write(client, newWriters, 3));
    expect(await index()).toEqual(built);
    expect(await disagreeing()).toEqual(agreeing);
  });
});

describe("the SQL of the email case migration", () => {
  it("builds and drops the index concurrently, outside a transaction, with upstream's name and expression", () => {
    expect(migration.CREATE_INDEX_SQL).toBe(
      "CREATE INDEX CONCURRENTLY users_lower_username_idx ON users (lower((username)::text))",
    );
    expect(migration.DROP_INDEX_SQL).toBe("DROP INDEX CONCURRENTLY IF EXISTS users_lower_username_idx");
    expect(migration.config).toEqual({ transaction: false });
  });
});
