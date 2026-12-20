import type { Client } from "pg";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startWriters } from "../../src/rehearsal/writers.ts";
import { migrateTo } from "../../target/migrate.ts";
import { idOf } from "../../target/seeding.ts";
import { insertInto } from "../../target/statements.ts";
import { TableName } from "../../target/tables.ts";
import { IDENTITIES } from "../../target/token-auth-method/seed.ts";
import { tokenAuthMethod } from "../../target/token-auth-method/target.ts";
import { waitUntil, waitUntilBlocked } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, rollBackTo, withClient } from "./support.ts";

const DATABASE = `${PREFIX}token_auth_method_online`;
const ROWS = 2500;
const CONFIGURED = idOf("identity", 1);
const UNCONFIGURED = idOf("identity", IDENTITIES + 1);
const { migrations, before, migration, oldWriters, newWriters } = tokenAuthMethod;

let url: string;

const migrate = () => migrateTo(url, migrations, "latest");

async function login(client: Client, identity: string, name: string): Promise<void> {
  await client.query(`INSERT INTO identity_access_tokens ("identityId", name) VALUES ($1, $2)`, [identity, name]);
}

async function count(client: Client, condition: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM identity_access_tokens WHERE ${condition}`);
  return rows[0]!.n;
}

async function methodOf(client: Client, name: string): Promise<string | null | undefined> {
  const { rows } = await client.query<{ authMethod: string | null }>(
    `SELECT "authMethod" FROM identity_access_tokens WHERE name = $1`,
    [name],
  );
  return rows[0]?.authMethod;
}

const setIdentity = (client: Client, identity: string, method: string | null) =>
  client.query(`UPDATE identities SET "authMethod" = $2 WHERE id = $1`, [identity, method]);

/** Whether the column may be null, or undefined without the column, and the checks and triggers the migration may leave. */
async function shape(client: Client) {
  const column = await client.query<{ nullable: boolean }>(
    `SELECT NOT attnotnull AS nullable FROM pg_attribute
     WHERE attrelid = 'identity_access_tokens'::regclass AND attname = 'authMethod'`,
  );
  const checks = await client.query("SELECT 1 FROM pg_constraint WHERE conrelid = 'identity_access_tokens'::regclass AND contype = 'c'");
  const triggers = await client.query("SELECT 1 FROM pg_trigger WHERE tgname LIKE '%auth_method'");
  const functions = await client.query("SELECT 1 FROM pg_proc WHERE proname LIKE '%auth_method'");
  return { nullable: column.rows[0]?.nullable, checks: checks.rowCount, triggers: triggers.rowCount, functions: functions.rowCount };
}

const DONE = { nullable: false, checks: 0, triggers: 2, functions: 2 };

/** Takes the finished migration back to before NOT NULL, as if it had been interrupted there, so that knex runs it again. */
async function interrupt(client: Client): Promise<void> {
  await client.query("DELETE FROM knex_migrations WHERE name = $1", [`${migration}.ts`]);
  await client.query(`ALTER TABLE identity_access_tokens ALTER COLUMN "authMethod" DROP NOT NULL`);
}

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, migrations, before);
  await tokenAuthMethod.seed(url, ROWS);
});

afterAll(() => dropTargetDatabase(DATABASE));

describe("the rewritten token-auth-method migration", () => {
  it("fills every token while the running release writes, and then serves both releases", async () => {
    const during = await startWriters({ url, statements: oldWriters, pauseMs: 2 });
    try {
      await during.settle();
      await migrate();
    } finally {
      await during.stop();
    }
    const together = [...oldWriters, ...newWriters.map((writer) => ({ ...writer, name: `new-${writer.name}` }))];
    const after = await startWriters({ url, statements: together, pauseMs: 2 });
    await after.settle();
    const stats = [...Object.values(await during.stop()), ...Object.values(await after.stop())];

    expect(stats.map(({ errors }) => errors)).toEqual(stats.map(() => ({})));
    await withClient(url, async (client) => {
      expect(await shape(client)).toEqual(DONE);
      for (const { name, sql } of tokenAuthMethod.agree) {
        expect((await client.query(sql)).rows, name).toEqual([{ n: 0 }]);
      }
    });
  });

  it("deletes the tokens of identities without an auth method in batches, and no others", async () => {
    const log = vi.spyOn(console, "log");
    await withClient(url, async (client) => {
      await client.query(
        `INSERT INTO identity_access_tokens ("identityId", name) SELECT $1::uuid, 'unconfigured' FROM generate_series(1, 1500)`,
        [UNCONFIGURED],
      );
      await migrate();
      const lines = log.mock.calls.map(([line]) => String(line));
      log.mockRestore();

      expect(lines).toContain(`Batch 3: updated 500 access tokens <> Total updated: ${ROWS}`);
      expect(lines).toContain("Batch 2: deleted 500 access tokens <> Total deleted: 1500");
      expect(await shape(client)).toEqual(DONE);
      expect(await count(client, "name = 'unconfigured'")).toBe(0);
      expect(await count(client, "true")).toBe(ROWS);
    });
  });

  it("completes while an identity without an auth method keeps logging in, which is refused from then on", async () => {
    const unconfigured = insertInto("unconfigured", TableName.IdentityAccessToken, () => ({ identityId: UNCONFIGURED }));
    const writers = await startWriters({ url, statements: [...oldWriters, unconfigured], pauseMs: 2 });
    try {
      await writers.settle();
      await migrate();
    } finally {
      await writers.stop();
    }
    const stats = await writers.stop();

    expect(stats["unconfigured"]!.successes).toBeGreaterThan(0);
    expect(oldWriters.map(({ name }) => stats[name]!.errors)).toEqual(oldWriters.map(() => ({})));
    await withClient(url, async (client) => {
      expect(await shape(client)).toEqual(DONE);
      expect(await count(client, `"identityId" = '${UNCONFIGURED}'`)).toBe(0);
      await expect(login(client, UNCONFIGURED, "refused")).rejects.toMatchObject({ code: "23502" });
    });
  });

  it("keeps tokens in step with their identity, but does not pass on that it has no auth method any more", async () => {
    await migrate();
    await withClient(url, async (client) => {
      await login(client, CONFIGURED, "mine");
      await login(client, idOf("identity", 2), "other");
      expect(await methodOf(client, "mine")).toBe("universal-auth");

      await setIdentity(client, CONFIGURED, "aws-auth");
      expect(await methodOf(client, "mine")).toBe("aws-auth");
      expect(await methodOf(client, "other")).toBe("kubernetes-auth");

      await setIdentity(client, CONFIGURED, null);
      expect(await methodOf(client, "mine")).toBe("aws-auth");
    });
  });

  it("does not let a login miss a change of its identity that is not committed yet", async () => {
    await migrate();
    await withClient(url, (changing) =>
      withClient(url, async (client) => {
        await changing.query("BEGIN");
        await setIdentity(changing, CONFIGURED, "aws-auth");
        const waiting = login(client, CONFIGURED, "waiting");
        await waitUntil("the login to wait for the identity", async () => {
          const { rowCount } = await changing.query(
            "SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))",
          );
          return rowCount! > 0;
        });
        await changing.query("COMMIT");
        await waiting;

        expect(await methodOf(client, "waiting")).toBe("aws-auth");
      }),
    );
  });

  it("finishes what an interrupted run left, and keeps a token that brought its own auth method", async () => {
    await migrate();
    await withClient(url, async (client) => {
      // As if the run had stopped with some batches still to do.
      await interrupt(client);
      await client.query(`UPDATE identity_access_tokens SET "authMethod" = NULL WHERE "accessTokenNumUses" < 20`);
      // A row that is written again moves to another ctid.
      const { rowCount: filledBefore } = await client.query(
        `CREATE TABLE filled_before AS SELECT id, ctid AS place FROM identity_access_tokens WHERE "authMethod" IS NOT NULL`,
      );
      expect(filledBefore).toBeGreaterThan(0);
      await login(client, UNCONFIGURED, "without");
      await client.query(
        `INSERT INTO identity_access_tokens ("identityId", name, "authMethod") VALUES ($1, 'with', 'universal-auth')`,
        [UNCONFIGURED],
      );
      await migrate();

      expect(await shape(client)).toEqual(DONE);
      expect(await methodOf(client, "without")).toBeUndefined();
      expect(await methodOf(client, "with")).toBe("universal-auth");
      expect(await count(client, "true")).toBe(ROWS + 1);
      const untouched = await client.query(
        "SELECT 1 FROM filled_before AS was JOIN identity_access_tokens AS token ON token.id = was.id AND token.ctid = was.place",
      );
      expect(untouched.rowCount).toBe(filledBefore);
    });
  });

  it("passes over a token the app has locked, and fills it once it is free", async () => {
    await migrate();
    await withClient(url, (holder) =>
      withClient(url, async (client) => {
        await interrupt(client);
        await client.query(`UPDATE identity_access_tokens SET "authMethod" = NULL`);
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM identity_access_tokens WHERE id = $1 FOR UPDATE", [idOf("token", 1)]);
        const migrating = migrate();
        await waitUntil("every other token to be filled", async () => (await count(client, `"authMethod" IS NULL`)) === 1);
        await holder.query("COMMIT");
        await migrating;

        expect(await shape(client)).toEqual(DONE);
        expect(await count(client, `"authMethod" IS NULL`)).toBe(0);
        expect(await count(client, "true")).toBe(ROWS);
      }),
    );
  });

  it("completes after a run that stopped between adding the check and validating it", async () => {
    await migrate();
    await withClient(url, async (client) => {
      await interrupt(client);
      await login(client, UNCONFIGURED, "configured late");
      await login(client, idOf("identity", IDENTITIES + 2), "never configured");
      await setIdentity(client, UNCONFIGURED, "aws-auth");
      expect(await methodOf(client, "configured late")).toBe("aws-auth");
      await client.query(
        `ALTER TABLE identity_access_tokens ADD CONSTRAINT identity_access_tokens_auth_method_filled
         CHECK ("authMethod" IS NOT NULL) NOT VALID`,
      );
      await migrate();

      expect(await shape(client)).toEqual(DONE);
      expect(await methodOf(client, "configured late")).toBe("aws-auth");
      expect(await methodOf(client, "never configured")).toBeUndefined();
      await login(client, CONFIGURED, "after");
      expect(await methodOf(client, "after")).toBe("universal-auth");
    });
  });

  it("gives up its place in the queue for a table lock, so that writes go on, and tries again", async () => {
    await withClient(url, (holder) =>
      withClient(url, async (client) => {
        await holder.query("BEGIN");
        await holder.query("LOCK TABLE identity_access_tokens IN ROW EXCLUSIVE MODE");
        const migrating = migrate();
        await waitUntilBlocked(url, 1);
        // Ends only once the migration no longer waits: the lock it waits for is still held.
        await login(client, CONFIGURED, "meanwhile");
        await holder.query("COMMIT");
        await migrating;

        expect(await shape(client)).toEqual(DONE);
        expect(await methodOf(client, "meanwhile")).toBe("universal-auth");
      }),
    );
  });

  it("waits only briefly for a table lock, and does not hold one until the disk has the log", async () => {
    await withClient(url, async (client) => {
      await client.query("CREATE TABLE ddl_settings (tag text, log_wait text, lock_wait text)");
      await client.query(`
        CREATE FUNCTION record_settings() RETURNS event_trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO ddl_settings VALUES (tg_tag, current_setting('synchronous_commit'), current_setting('lock_timeout'));
        END $$`);
      await client.query(`
        CREATE EVENT TRIGGER record_settings ON ddl_command_end WHEN TAG IN ('ALTER TABLE', 'CREATE TRIGGER')
        EXECUTE FUNCTION record_settings()`);
      await migrate();

      const { rows } = await client.query("SELECT DISTINCT tag, log_wait, lock_wait FROM ddl_settings ORDER BY tag");
      expect(rows).toEqual([
        { tag: "ALTER TABLE", log_wait: "off", lock_wait: "50ms" },
        { tag: "CREATE TRIGGER", log_wait: "off", lock_wait: "50ms" },
      ]);
    });
  });

  it("rolls back to the base and leaves the identities alone", async () => {
    await migrate();
    await rollBackTo(url, migrations, before);
    await withClient(url, async (client) => {
      expect(await shape(client)).toEqual({ nullable: undefined, checks: 0, triggers: 0, functions: 0 });
      await login(client, CONFIGURED, "after");
      expect(await count(client, "true")).toBe(ROWS + 1);
      const { rows } = await client.query(`SELECT count("authMethod")::int AS n FROM identities`);
      expect(rows).toEqual([{ n: IDENTITIES }]);
    });
  });
});
