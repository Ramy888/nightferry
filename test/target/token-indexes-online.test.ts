import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import * as migration from "../../target/token-indexes/migrations/20250710022434_add-index-for-access-token.ts";
import { tokenIndexes } from "../../target/token-indexes/target.ts";
import { newWriters, oldWriters } from "../../target/token-indexes/writers.ts";
import { migrateTo } from "../../target/migrate.ts";
import { sleep, waitUntil } from "../rehearsal/support.ts";
import { byCode, dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_target_token_indexes_online";
const ORIGINAL = "nf_test_target_token_indexes_original";
const NAMES = migration.INDEXES.map(({ name }) => name);

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, tokenIndexes.migrations, tokenIndexes.before);
  await tokenIndexes.seed(url, 1000);
  db = knex({ client: "pg", connection: url });
});
afterEach(() => db.destroy());
afterAll(async () => {
  await dropTargetDatabase(DATABASE);
  await dropTargetDatabase(ORIGINAL);
});

const schema = () => withClient(url, readSchema);

/** The migration's indexes that exist, by name, with whether they are valid. */
const added = async (): Promise<Record<string, boolean>> => {
  const { rows } = await db.raw<{ rows: { name: string; valid: boolean }[] }>(
    `SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = ANY(?)`,
    [NAMES],
  );
  return Object.fromEntries(rows.map(({ name, valid }) => [name, valid]).sort(([a], [b]) => byCode(String(a), String(b))));
};
const allValid = Object.fromEntries([...NAMES].sort(byCode).map((name) => [name, true]));

const disagreeing = async (): Promise<number[]> => {
  const counts: number[] = [];
  for (const { sql } of tokenIndexes.agree) counts.push((await db.raw(sql)).rows[0].n);
  return counts;
};
const agreeing = tokenIndexes.agree.map(() => 0);

const write = async (client: Client, writers: WriteStatement[], n: number) => {
  for (const { name, sql, params } of writers) {
    expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
  }
};

// An open transaction of the app on the tokens, which a CONCURRENTLY build waits for, until `use` has written.
const whileAppTransactionIsOpen = (use: (client: Client) => Promise<unknown>) =>
  withClient(url, (holder) =>
    withClient(url, async (other) => {
      await holder.query("BEGIN; LOCK TABLE identity_access_tokens IN ROW EXCLUSIVE MODE");
      const settled = Promise.allSettled([migration.up(db)]);
      try {
        await waitUntil("the migration to wait for the open transaction", async () => {
          const { rowCount } = await other.query(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          );
          return rowCount === 1;
        });
        await use(other);
      } finally {
        await holder.query("COMMIT");
      }
      return (await settled)[0];
    }),
  );

// A knex whose only connection is `client`, so the test sees the session the migration ran on.
const onConnection = (run: (inner: Knex, client: Client) => Promise<unknown>) =>
  withClient(url, async (client) => {
    const inner = knex({ client: "pg", connection: url, pool: { min: 0, max: 1 } });
    inner.client.acquireConnection = async () => client;
    inner.client.releaseConnection = async () => undefined;
    try {
      await run(inner, client);
    } finally {
      await inner.destroy();
    }
  });

const timeoutOf = async (client: Client): Promise<string> =>
  (await client.query<{ statement_timeout: string }>("SHOW statement_timeout")).rows[0]!.statement_timeout;

describe("the access token index migration on a running app", () => {
  it("builds the same indexes as upstream's migration and destroys nothing", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, "test/judge/originals/token-indexes", "latest");
    const original = await withClient(originalUrl, readSchema);

    await migrateTo(url, tokenIndexes.migrations, "latest");

    const rewritten = await schema();
    expect(compareSchemas({ before, original, rewritten })).toEqual({ missing: [], loosened: [], destroyed: [] });
    expect(rewritten.identity_access_tokens!.indexes).toEqual(original.identity_access_tokens!.indexes);
  });

  it("lets login, renewal and revocation go on while a build waits for an open transaction", async () => {
    const outcome = await whileAppTransactionIsOpen(async (client) => {
      await client.query("SET lock_timeout = '250ms'");
      for (let n = 1; n <= 20; n++) {
        await write(client, oldWriters, n);
        await sleep(50);
      }
    });

    expect(outcome).toMatchObject({ status: "fulfilled" });
    expect(await added()).toEqual(allValid);
    expect(await disagreeing()).toEqual(agreeing);
  });

  it("rebuilds an index an interrupted run left invalid and builds one it did not reach", async () => {
    await migration.up(db);
    await db.raw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'idx_iat_identity_id'::regclass`);
    await db.raw(`DROP INDEX idx_iat_ua_client_secret_id`);

    await migration.up(db);

    expect(await added()).toEqual(allValid);
    expect(await disagreeing()).toEqual(agreeing);
  });

  it("changes nothing when it runs again after it finished", async () => {
    await migration.up(db);
    const finished = await schema();

    await migration.up(db);

    expect(await schema()).toEqual(finished);
  });

  it("refuses an index of the same name with another definition rather than taking it for its own", async () => {
    await db.raw(`CREATE INDEX idx_iat_identity_id ON identity_access_tokens ("authMethod")`);

    await expect(migration.up(db)).rejects.toThrow(/different definition/);
  });

  it("raises statement_timeout for its own session only and puts it back, also when it fails", async () => {
    await onConnection(async (inner, client) => {
      await client.query("SET statement_timeout = '7s'");
      const seen: string[] = [];
      const query = client.query.bind(client) as (sql: string, params?: unknown[]) => Promise<unknown>;
      client.query = (async (sql: string, params?: unknown[]) => {
        if (typeof sql === "string" && sql.startsWith("CREATE INDEX")) seen.push(await timeoutOf(client));
        return query(sql, params);
      }) as typeof client.query;

      await migration.up(inner);
      expect(seen).toEqual(["30min", "30min"]);
      expect(await timeoutOf(client)).toBe("7s");

      await db.raw(`DROP INDEX idx_iat_identity_id`);
      await db.raw(`CREATE INDEX idx_iat_identity_id ON identity_access_tokens ("authMethod")`);
      await expect(migration.up(inner)).rejects.toThrow(/different definition/);
      expect(await timeoutOf(client)).toBe("7s");

      await migration.down(inner);
      expect(await timeoutOf(client)).toBe("7s");
    });
    expect(await added()).toEqual({});
  });

  it("goes back, also when repeated, and both releases write before and after", async () => {
    await migration.up(db);
    await withClient(url, (client) => write(client, oldWriters, 1));

    await migration.down(db);
    await migration.down(db);

    expect(await added()).toEqual({});
    await withClient(url, (client) => write(client, oldWriters, 2));
    await migration.up(db);
    await withClient(url, (client) => write(client, newWriters, 3));
    expect(await added()).toEqual(allValid);
    expect(await disagreeing()).toEqual(agreeing);
  });
});

describe("the SQL of the access token indexes", () => {
  it("builds and drops concurrently, outside a transaction, with upstream's names and columns", () => {
    expect(migration.INDEXES.map(migration.createSql)).toEqual([
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_iat_identity_id ON identity_access_tokens ("identityId")`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_iat_ua_client_secret_id ON identity_access_tokens ("identityUAClientSecretId")`,
    ]);
    expect(NAMES.map(migration.dropSql)).toEqual([
      "DROP INDEX CONCURRENTLY IF EXISTS idx_iat_identity_id",
      "DROP INDEX CONCURRENTLY IF EXISTS idx_iat_ua_client_secret_id",
    ]);
    expect(migration.config).toEqual({ transaction: false });
  });
});
