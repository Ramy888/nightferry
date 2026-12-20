import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import * as migration from "../../target/token-auth-method/migrations/20241014084900_identity-multiple-auth-methods.ts";
import { tokenAuthMethod } from "../../target/token-auth-method/target.ts";
import { migrateTo } from "../../target/migrate.ts";
import { idOf } from "../../target/seeding.ts";
import { waitUntil } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_target_token_online";
const ORIGINAL = "nf_test_target_token_online_original";
// More than two batches.
const ROWS = 2500;
const TOKENS = "identity_access_tokens";

const { agree, before: BASE, migrations, newWriters, oldWriters, seed } = tokenAuthMethod;
const [login] = oldWriters;
const token = (n: number) => idOf("token", n);
const identity = (n: number) => idOf("identity", n);

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, migrations, BASE);
  await seed(url, ROWS);
  db = knex({ client: "pg", connection: url });
});
afterEach(() => db.destroy());
afterAll(async () => {
  await dropTargetDatabase(DATABASE);
  await dropTargetDatabase(ORIGINAL);
});

const schema = () => withClient(url, readSchema);

const methods = async (): Promise<Record<string, string | null>> => {
  const { rows } = await db.raw<{ rows: { id: string; authMethod: string | null }[] }>(
    `SELECT "id", "authMethod" FROM ${TOKENS}`,
  );
  return Object.fromEntries(rows.map(({ id, authMethod }) => [id, authMethod]));
};

const expectAgreement = async () => {
  for (const { name, sql } of agree) expect((await db.raw(sql)).rows, name).toEqual([{ n: 0 }]);
};

const write = async (client: Client, writers: typeof oldWriters, n: number) => {
  for (const { name, sql, params } of writers) {
    expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
  }
};

const untilWaitingFor = (client: Client, lock: string) =>
  waitUntil(`the migration to wait for a ${lock} lock`, async () => {
    const { rowCount } = await client.query(
      `SELECT 1 FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = $1`,
      [lock],
    );
    return rowCount! > 0;
  });

/** Stops the migration in its first batch for as long as another session holds the advisory lock. */
const stopInFirstBatch = () =>
  db.raw(`
    CREATE FUNCTION stop_batch() RETURNS trigger AS $$
    BEGIN PERFORM pg_advisory_xact_lock_shared(1); RETURN NEW; END; $$ LANGUAGE plpgsql;
    CREATE TRIGGER stop_batch BEFORE UPDATE ON ${TOKENS} FOR EACH ROW EXECUTE FUNCTION stop_batch()
  `);

/** Runs `up` against a transaction that begins with `hold`, and commits it once `use` is over. `up` must succeed. */
const migrateAgainst = (hold: string, use: (other: Client, holder: Client) => Promise<unknown>) =>
  withClient(url, (holder) =>
    withClient(url, async (other) => {
      await holder.query("BEGIN");
      await holder.query(hold);
      const settled = Promise.allSettled([migration.up(db)]);
      try {
        await use(other, holder);
      } finally {
        await holder.query("COMMIT");
        await settled;
      }
      expect((await settled)[0]).toMatchObject({ status: "fulfilled" });
    }),
  );

describe("the auth method migration on a running app", () => {
  it("delivers everything upstream's migration does and destroys nothing", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, "test/judge/originals/token-auth-method", "latest");
    const original = await withClient(originalUrl, readSchema);

    await migrateTo(url, migrations, "latest");

    const rewritten = await schema();
    expect(compareSchemas({ before, original, rewritten })).toEqual({ missing: [], loosened: [], destroyed: [] });
    expect(rewritten[TOKENS]!.columns.authMethod).toMatchObject({ nullable: false });
    expect(rewritten[TOKENS]!.constraints.filter(({ kind }) => kind === "check")).toEqual([]);
  });

  it("gives every token across batches the auth method of its identity, and deletes none", async () => {
    await migration.up(db);

    const found = await methods();
    expect(Object.keys(found)).toHaveLength(ROWS);
    expect(found[token(1)]).toBe("kubernetes-auth");
    expect(found[token(ROWS)]).toBe("universal-auth");
    await expectAgreement();
  });

  it("lets writes through while it waits for a long transaction on the tokens", async () => {
    await migrateAgainst(`LOCK TABLE ${TOKENS} IN ROW EXCLUSIVE MODE`, async (client) => {
      await untilWaitingFor(client, "relation");
      await client.query("SET lock_timeout = '1s'");
      for (let n = 1; n <= 20; n++) await write(client, oldWriters, n);
    });

    await expectAgreement();
  });

  it("gives the logins of the running release an auth method while a batch is in flight", async () => {
    await stopInFirstBatch();

    await migrateAgainst("SELECT pg_advisory_lock(1)", async (client, holder) => {
      await untilWaitingFor(client, "advisory");
      await client.query("SET lock_timeout = '1s'");
      for (let n = 1; n <= 20; n++) await write(client, [login!], n);
      await holder.query("SELECT pg_advisory_unlock(1)");
    });

    expect(Object.values(await methods())).not.toContain(null);
    await expectAgreement();
  });

  it("finishes what an interrupted run left, and keeps the auth methods it gave", async () => {
    await migration.up(db);
    const given = await methods();
    await db.raw(`ALTER TABLE ${TOKENS} ALTER COLUMN "authMethod" DROP NOT NULL`);
    await db.raw(`UPDATE ${TOKENS} SET "authMethod" = NULL WHERE "id" = ANY (?::text[])`, [[2, 7, ROWS].map(token)]);
    await db.raw(
      `ALTER TABLE ${TOKENS} ADD CONSTRAINT identity_access_tokens_auth_method_not_null CHECK ("authMethod" IS NOT NULL) NOT VALID`,
    );

    await migration.up(db);

    expect(await methods()).toEqual(given);
    const { columns, constraints } = (await schema())[TOKENS]!;
    expect(columns.authMethod).toMatchObject({ nullable: false });
    expect(constraints.filter(({ kind }) => kind === "check")).toEqual([]);
  });

  it("asks for every lock of an ALTER TABLE, VALIDATE included, with a lock_timeout of 100 ms", async () => {
    await db.raw(`
      CREATE TABLE altered (command text, lock_timeout text);
      CREATE FUNCTION record_alter() RETURNS event_trigger AS $$
      BEGIN
        INSERT INTO altered SELECT current_query(), current_setting('lock_timeout');
      END; $$ LANGUAGE plpgsql;
      CREATE EVENT TRIGGER record_alter ON ddl_command_start WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION record_alter()
    `);
    try {
      await migration.up(db);
    } finally {
      await db.raw("DROP EVENT TRIGGER record_alter");
    }

    const { rows } = await db.raw<{ rows: { command: string; lock_timeout: string }[] }>(
      "SELECT command, lock_timeout FROM altered",
    );
    expect(rows.some(({ command }) => command.includes("VALIDATE CONSTRAINT"))).toBe(true);
    expect(rows.filter(({ lock_timeout }) => lock_timeout !== "100ms")).toEqual([]);
  });

  it("changes nothing when it runs again after it finished", async () => {
    await migration.up(db);
    const finished = { schema: await schema(), methods: await methods() };

    await migration.up(db);

    expect({ schema: await schema(), methods: await methods() }).toEqual(finished);
  });

  it("deletes no token of an identity without an auth method, and stops before NOT NULL", async () => {
    await db(TOKENS).insert({ id: "orphan", identityId: identity(101) });

    await expect(migration.up(db)).rejects.toThrow(/violated/);

    expect(await methods()).toMatchObject({ orphan: null, [token(1)]: "kubernetes-auth" });
    expect((await schema())[TOKENS]!.columns.authMethod).toMatchObject({ nullable: true });
  });

  it("goes back to an optional column without triggers, keeps the auth methods, and can run again", async () => {
    await migration.up(db);
    const given = await methods();

    await migration.down(db);
    await migration.down(db);

    expect((await schema())[TOKENS]!.columns.authMethod).toMatchObject({ nullable: true });
    expect(await methods()).toEqual(given);
    await withClient(url, (client) => write(client, [login!], 1));
    expect(Object.values(await methods())).toContain(null);
    await migration.up(db);
    expect(await methods()).toMatchObject(given);
    await expectAgreement();
  });
});

describe("the two releases side by side", () => {
  beforeEach(() => migration.up(db));

  it("both write, and every token keeps the auth method of its identity", async () => {
    await withClient(url, async (client) => {
      for (const n of [1, 2, 3]) {
        await write(client, oldWriters, n);
        await write(client, newWriters, n);
      }
    });

    await expectAgreement();
  });

  it("keeps an auth method a release gives at login", async () => {
    const [row] = await db(TOKENS).insert({ identityId: identity(1), authMethod: "token-auth" }).returning("authMethod");

    expect(row).toEqual({ authMethod: "token-auth" });
  });

  it("carries a change to an identity's auth method to its tokens", async () => {
    await db("identities").where({ id: identity(2) }).update({ authMethod: "aws-auth" });
    await db("identities").where({ id: identity(2) }).update({ name: "renamed" });

    const { rows } = await db.raw<{ rows: { authMethod: string; n: number }[] }>(
      `SELECT "authMethod", count(*)::int AS n FROM ${TOKENS} WHERE "identityId" = ? GROUP BY "authMethod"`,
      [identity(2)],
    );
    expect(rows).toEqual([{ authMethod: "aws-auth", n: ROWS / 100 }]);
    await expectAgreement();
  });
});
