import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import * as migration from "../../target/secret-indexes/migrations/20240522225402_secrets-index-on-folder-id-user-id.ts";
import { secretIndexes } from "../../target/secret-indexes/target.ts";
import { newWriters, oldWriters } from "../../target/secret-indexes/writers.ts";
import { migrateTo } from "../../target/migrate.ts";
import { sleep, waitUntil } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_target_secret_indexes_online";
const ORIGINAL = "nf_test_target_secret_indexes_original";

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, secretIndexes.migrations, secretIndexes.before);
  await secretIndexes.seed(url, 1000);
  db = knex({ client: "pg", connection: url });
});
afterEach(() => db.destroy());
afterAll(async () => {
  await dropTargetDatabase(DATABASE);
  await dropTargetDatabase(ORIGINAL);
});

const schema = () => withClient(url, readSchema);

/** Whether the index exists and is valid, or undefined when it is not there. */
const indexValid = async (): Promise<boolean | undefined> => {
  const { rows } = await db.raw<{ rows: { valid: boolean }[] }>(
    `SELECT i.indisvalid AS valid FROM pg_index i WHERE i.indexrelid = to_regclass(?)`,
    [migration.INDEX_NAME],
  );
  return rows[0]?.valid;
};

const disagreeing = async (): Promise<number[]> => {
  const counts: number[] = [];
  for (const { sql } of secretIndexes.agree) counts.push((await db.raw(sql)).rows[0].n);
  return counts;
};
const agreeing = secretIndexes.agree.map(() => 0);

const write = async (client: Client, writers: WriteStatement[], n: number) => {
  for (const { name, sql, params } of writers) {
    expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
  }
};

// An open transaction of the app on the secrets, which a CONCURRENTLY build waits for, until `use` has written.
const whileAppTransactionIsOpen = (use: (client: Client) => Promise<unknown>) =>
  withClient(url, (holder) =>
    withClient(url, async (other) => {
      await holder.query("BEGIN; LOCK TABLE secrets IN ROW EXCLUSIVE MODE");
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

describe("the secrets index migration on a running app", () => {
  it("builds the same schema as upstream's migration and destroys nothing", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, "test/judge/originals/secret-indexes", "latest");
    const original = await withClient(originalUrl, readSchema);

    await migrateTo(url, secretIndexes.migrations, "latest");

    const rewritten = await schema();
    expect(compareSchemas({ before, original, rewritten })).toEqual({ missing: [], loosened: [], destroyed: [] });
    expect(rewritten.secrets!.indexes).toEqual(original.secrets!.indexes);
  });

  it("lets every write of the running release go on while the build waits for an open transaction", async () => {
    const outcome = await whileAppTransactionIsOpen(async (client) => {
      await client.query("SET lock_timeout = '250ms'");
      for (let n = 1; n <= 20; n++) {
        await write(client, oldWriters, n);
        await sleep(50);
      }
    });

    expect(outcome).toMatchObject({ status: "fulfilled" });
    expect(await indexValid()).toBe(true);
    expect(await disagreeing()).toEqual(agreeing);
  });

  it("rebuilds an index an interrupted run left invalid", async () => {
    await migration.up(db);
    await db.raw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = ?::regclass`, [migration.INDEX_NAME]);

    await migration.up(db);

    expect(await indexValid()).toBe(true);
    expect(await disagreeing()).toEqual(agreeing);
  });

  it("changes nothing when it runs again after it finished", async () => {
    await migration.up(db);
    const finished = await schema();

    await migration.up(db);

    expect(await schema()).toEqual(finished);
  });

  it("refuses an index of the same name with another definition rather than taking it for its own", async () => {
    await db.raw(`CREATE INDEX "${migration.INDEX_NAME}" ON secrets ("userId")`);

    await expect(migration.up(db)).rejects.toThrow(/different definition/);
  });

  it("does nothing when a column is not there, as upstream does", async () => {
    await db.raw(`ALTER TABLE secrets RENAME COLUMN "userId" TO "renamedForTest"`);

    await migration.up(db);
    expect(await indexValid()).toBeUndefined();

    await db.raw(`CREATE INDEX "${migration.INDEX_NAME}" ON secrets ("folderId", "renamedForTest")`);
    await migration.down(db);
    expect(await indexValid()).toBe(true);
  });

  it("does nothing when the table is not there, as upstream does", async () => {
    await db.raw(`ALTER TABLE secrets RENAME TO secrets_renamed_for_test`);

    await migration.up(db);
    await migration.down(db);

    expect(await indexValid()).toBeUndefined();
  });

  it("refuses to run inside a transaction, before it changes anything", async () => {
    await db.transaction(async (trx) => {
      await expect(migration.up(trx)).rejects.toThrow(migration.IN_TRANSACTION_MESSAGE);
    });
    expect(await indexValid()).toBeUndefined();

    await migration.up(db);
    await db.transaction(async (trx) => {
      await expect(migration.down(trx)).rejects.toThrow(migration.IN_TRANSACTION_MESSAGE);
    });
    expect(await indexValid()).toBe(true);
  });

  // A knex whose only connection is `client`, so the migration sees the transaction opened on it.
  const onConnection = async (opening: string[], run: (inner: Knex) => Promise<unknown>) =>
    withClient(url, async (client) => {
      for (const sql of opening) await client.query(sql);
      const inner = knex({ client: "pg", connection: url, pool: { min: 0, max: 1 } });
      inner.client.acquireConnection = async () => client;
      inner.client.releaseConnection = async () => undefined;
      try {
        await run(inner);
      } finally {
        await client.query("ROLLBACK");
        await inner.destroy();
      }
    });

  it("refuses a transaction that knex did not open once it has an id", async () => {
    await onConnection(["BEGIN", "SELECT txid_current()"], (inner) =>
      expect(migration.up(inner)).rejects.toThrow(migration.IN_TRANSACTION_MESSAGE),
    );
    expect(await indexValid()).toBeUndefined();
  });

  it("refuses a transaction that knex did not open before it has done anything", async () => {
    await onConnection(["BEGIN"], (inner) => expect(migration.up(inner)).rejects.toThrow(migration.IN_TRANSACTION_MESSAGE));
    expect(await indexValid()).toBeUndefined();

    await migration.up(db);
    await onConnection(["BEGIN"], (inner) => expect(migration.down(inner)).rejects.toThrow(migration.IN_TRANSACTION_MESSAGE));
    expect(await indexValid()).toBe(true);
  });

  it("checks for a transaction and changes the index on the one connection it holds", async () => {
    const inner = knex({ client: "pg", connection: url, pool: { min: 0, max: 1 } });
    const acquired: unknown[] = [];
    const acquire = inner.client.acquireConnection.bind(inner.client);
    inner.client.acquireConnection = async () => {
      const connection = await acquire();
      acquired.push(connection);
      return connection;
    };
    try {
      await migration.up(inner);
      expect(await indexValid()).toBe(true);
      await migration.down(inner);
      expect(await indexValid()).toBeUndefined();
    } finally {
      await inner.destroy();
    }
    expect(acquired).toHaveLength(2);
  });

  it("goes back, also when repeated, and both releases write before and after", async () => {
    await migration.up(db);
    await withClient(url, (client) => write(client, oldWriters, 1));

    await migration.down(db);
    await migration.down(db);

    expect(await indexValid()).toBeUndefined();
    await withClient(url, (client) => write(client, oldWriters, 2));
    await migration.up(db);
    await withClient(url, (client) => write(client, newWriters, 3));
    expect(await indexValid()).toBe(true);
    expect(await disagreeing()).toEqual(agreeing);
  });
});

describe("the SQL of the secrets index", () => {
  it("builds and drops concurrently, only when needed, on the folder and the user", () => {
    expect(migration.CREATE_INDEX_SQL).toBe(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "secrets_folderid_userid_index" ON "secrets" ("folderId", "userId")`,
    );
    expect(migration.DROP_INDEX_SQL).toBe(`DROP INDEX CONCURRENTLY IF EXISTS "secrets_folderid_userid_index"`);
    expect(migration.config).toEqual({ transaction: false });
  });
});
