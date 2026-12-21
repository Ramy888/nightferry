import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import * as migration from "../../target/folder-index/migrations/20250319134021_recursive-folder-index.ts";
import { folderIndex } from "../../target/folder-index/target.ts";
import { newWriters, oldWriters } from "../../target/folder-index/writers.ts";
import { migrateTo } from "../../target/migrate.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { sleep, waitUntil } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_target_folder_index_online";
const ORIGINAL = "nf_test_target_folder_index_original";

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, folderIndex.migrations, folderIndex.before);
  await folderIndex.seed(url, 1000);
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
  for (const { sql } of folderIndex.agree) counts.push((await db.raw(sql)).rows[0].n);
  return counts;
};
const agreeing = folderIndex.agree.map(() => 0);

const write = async (client: Client, writers: WriteStatement[], n: number) => {
  for (const { name, sql, params } of writers) {
    expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
  }
};

// An open transaction of the app on the folders, which a CONCURRENTLY build waits for, until `use` has written.
const whileAppTransactionIsOpen = (use: (client: Client) => Promise<unknown>) =>
  withClient(url, (holder) =>
    withClient(url, async (other) => {
      await holder.query("BEGIN; LOCK TABLE secret_folders IN ROW EXCLUSIVE MODE");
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

describe("the folder index migration on a running app", () => {
  it("builds the same schema as upstream's migration and destroys nothing", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, "test/judge/originals/folder-index", "latest");
    const original = await withClient(originalUrl, readSchema);

    await migrateTo(url, folderIndex.migrations, "latest");

    const rewritten = await schema();
    expect(compareSchemas({ before, original, rewritten })).toEqual({ missing: [], loosened: [], destroyed: [] });
    expect(rewritten.secret_folders!.indexes).toEqual(original.secret_folders!.indexes);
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
    await db.raw(`CREATE INDEX "${migration.INDEX_NAME}" ON secret_folders ("name")`);

    await expect(migration.up(db)).rejects.toThrow(/different definition/);
  });

  it("does nothing when a column is not there, as upstream does", async () => {
    await db.raw(`ALTER TABLE secret_folders RENAME COLUMN "parentId" TO "renamedForTest"`);

    await migration.up(db);
    expect(await indexValid()).toBeUndefined();

    await db.raw(`CREATE INDEX "${migration.INDEX_NAME}" ON secret_folders ("renamedForTest", "name")`);
    await migration.down(db);
    expect(await indexValid()).toBe(true);
  });

  it("refuses to run inside a transaction, before it changes anything", async () => {
    await db.transaction(async (trx) => {
      await expect(migration.up(trx)).rejects.toThrow(migration.IN_TRANSACTION_MESSAGE);
    });
    expect(await indexValid()).toBeUndefined();

    await migration.up(db);
    await db.transaction(async (trx) => {
      await expect(migration.down(trx)).rejects.toThrow(/must not run inside a transaction block/);
    });
    expect(await indexValid()).toBe(true);
  });

  it("refuses a transaction that knex did not open once it has written", async () => {
    await withClient(url, async (client) => {
      await client.query("BEGIN");
      await client.query("SELECT txid_current()");
      const inner = knex({ client: "pg", connection: url, pool: { min: 0, max: 1 } });
      inner.client.acquireConnection = async () => client;
      inner.client.releaseConnection = async () => undefined;
      try {
        await expect(migration.up(inner)).rejects.toThrow(migration.IN_TRANSACTION_MESSAGE);
      } finally {
        await client.query("ROLLBACK");
        await inner.destroy();
      }
    });
    expect(await indexValid()).toBeUndefined();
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

describe("the SQL of the build", () => {
  it("builds concurrently, only when the index is not there, on the parent and the name", () => {
    expect(migration.CREATE_INDEX_SQL).toBe(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "secret_folders_parentid_name_index" ON "secret_folders" ("parentId", "name")`,
    );
    expect(migration.config).toEqual({ transaction: false });
  });
});
