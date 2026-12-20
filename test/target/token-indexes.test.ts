import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrateTo } from "../../target/migrate.ts";
import { down, up } from "../../target/token-indexes/migrations/20250710022434_add-index-for-access-token.ts";
import { tokenIndexes } from "../../target/token-indexes/target.ts";
import { waitUntil } from "../rehearsal/support.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, rollBackTo, withClient } from "./support.ts";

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

describe("the migration of token-indexes while the app writes", () => {
  const database = `${PREFIX}token_indexes_live`;
  const { migrations, before } = tokenIndexes;
  const BOTH = [
    { name: "idx_iat_identity_id", valid: true, column: "identityId" },
    { name: "idx_iat_ua_client_secret_id", valid: true, column: "identityUAClientSecretId" },
  ];
  let url: string;

  const migrate = () => migrateTo(url, migrations, "latest");
  const rollBack = () => rollBackTo(url, migrations, before);

  const indexes = () =>
    withClient(url, async (client) => {
      const { rows } = await client.query(
        `SELECT c.relname AS name, i.indisvalid AS valid, a.attname AS column
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
         WHERE i.indrelid = 'identity_access_tokens'::regclass AND NOT i.indisprimary
         ORDER BY c.relname`,
      );
      return rows;
    });

  /** The sessions that wait for a lock in the test's database. */
  const waiting = async (client: Client): Promise<number[]> => {
    const { rows } = await client.query<{ pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
    );
    return rows.map(({ pid }) => pid);
  };

  const send = async (client: Client, n: number): Promise<void> => {
    for (const { name, sql, params } of tokenIndexes.newWriters) {
      expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
    }
  };

  /** Starts `work` beside a transaction that has written, calls `meanwhile` once it waits for that one, then lets it go on. */
  const besideOpenWrite = (work: () => Promise<void>, meanwhile: (client: Client, pid: number) => Promise<void>) =>
    withClient(url, (writer) =>
      withClient(url, async (client) => {
        await writer.query("BEGIN");
        await send(writer, 1);
        const result = work().then(
          () => undefined,
          (error: unknown) => error,
        );
        try {
          await waitUntil("the migration to wait for the open write", async () => (await waiting(client)).length > 0);
          const [pid] = await waiting(client);
          await meanwhile(client, pid!);
        } finally {
          await writer.query("COMMIT");
          await result;
        }
        return result;
      }),
    );

  const writeWithoutWaiting = async (client: Client): Promise<void> => {
    await client.query("SET lock_timeout = '1s'");
    await send(client, 2);
  };

  beforeEach(async () => {
    url = await freshDatabase(database);
    await migrateTo(url, migrations, before);
    await tokenIndexes.seed(url, 1000);
  });
  afterAll(() => dropTargetDatabase(database));

  it("lets logins, renewals and revocations through while it waits to build", async () => {
    expect(await besideOpenWrite(migrate, writeWithoutWaiting)).toBeUndefined();
    expect(await indexes()).toEqual(BOTH);
  });

  it("lets them through while it waits to drop the indexes again", async () => {
    await migrate();
    expect(await besideOpenWrite(rollBack, writeWithoutWaiting)).toBeUndefined();
    expect(await indexes()).toEqual([]);
  });

  it("rebuilds the invalid index that an interrupted build leaves", async () => {
    const error = await besideOpenWrite(migrate, async (client, pid) => {
      await client.query("SELECT pg_cancel_backend($1)", [pid]);
      await waitUntil("the build to stop", async () => (await waiting(client)).length === 0);
    });
    expect(error).toMatchObject({ code: "57014" });
    expect(await indexes()).toEqual([{ ...BOTH[0], valid: false }]);

    await migrate();
    expect(await indexes()).toEqual(BOTH);
  });

  it("can run again in both directions", async () => {
    const db = knex({ client: "pg", connection: url });
    try {
      await up(db);
      await up(db);
      expect(await indexes()).toEqual(BOTH);
      await down(db);
      await down(db);
      expect(await indexes()).toEqual([]);
    } finally {
      await db.destroy();
    }
  });

  it("gives every build and drop 30 minutes to wait, whatever the session allowed", async () => {
    const db = knex({ client: "pg", connection: url, pool: { min: 1, max: 1 } });
    const seen: { command: string; statement: string; lock: string }[] = [];
    try {
      await db.raw("SET lock_timeout = '50ms'");
      const connection: Client = await db.client.acquireConnection();
      const query = connection.query.bind(connection);
      const recordTimeouts = async (sql: string, params?: unknown[]) => {
        if (sql.includes("CONCURRENTLY")) {
          const { rows } = await query<{ statement: string; lock: string }>(
            "SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock",
          );
          seen.push({ command: sql.split(" ")[0]!, ...rows[0]! });
        }
        return query(sql, params);
      };
      Object.assign(connection, { query: recordTimeouts });
      await db.client.releaseConnection(connection);

      await up(db);
      await withClient(url, (client) =>
        client.query("UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'idx_iat_identity_id'::regclass"),
      );
      await up(db);
      await down(db);
    } finally {
      await db.destroy();
    }
    const limits = { statement: "30min", lock: "30min" };
    expect(seen).toEqual(
      ["CREATE", "CREATE", "DROP", "CREATE", "DROP", "DROP"].map((command) => ({ command, ...limits })),
    );
  });

  it("drops the indexes although a write stays open for longer than the session's lock_timeout", async () => {
    await migrate();
    const db = knex({ client: "pg", connection: url, pool: { min: 1, max: 1 } });
    try {
      await db.raw("SET lock_timeout = '50ms'");
      const error = await besideOpenWrite(
        () => down(db),
        async (client) => {
          await client.query("SELECT pg_sleep(0.3)");
        },
      );
      expect(error).toBeUndefined();
      expect(await indexes()).toEqual([]);
    } finally {
      await db.destroy();
    }
  });

  it("puts the timeouts of the session back, also when it fails", async () => {
    const db = knex({ client: "pg", connection: url, pool: { min: 1, max: 1 } });
    const timeouts = async () => {
      const { rows } = await db.raw(
        "SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock",
      );
      return rows[0];
    };
    try {
      await db.raw("SET statement_timeout = '50s'");
      await db.raw("SET lock_timeout = '7s'");
      await up(db);
      expect(await timeouts()).toEqual({ statement: "50s", lock: "7s" });
      await down(db);
      expect(await timeouts()).toEqual({ statement: "50s", lock: "7s" });

      await db.raw("CREATE INDEX idx_iat_identity_id ON identities (id)");
      await expect(up(db)).rejects.toThrow(/already exists on table identities/);
      expect(await timeouts()).toEqual({ statement: "50s", lock: "7s" });
    } finally {
      await db.destroy();
    }
  });
});
