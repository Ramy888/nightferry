import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { migrateTo } from "../../target/migrate.ts";
import * as columns from "../../target/metadata-certificate/migrations/20260227211617_add-certificate-to-resource-metadata.ts";
import * as indexes from "../../target/metadata-certificate/migrations/20260227211618_add-certificate-to-resource-metadata-indexes.ts";
import * as keys from "../../target/metadata-certificate/migrations/20260227211619_add-certificate-to-resource-metadata-foreign-keys.ts";
import * as validation from "../../target/metadata-certificate/migrations/20260227211620_validate-certificate-to-resource-metadata-foreign-keys.ts";
import { addForeignKeySql, createIndexSql, FOREIGN_KEYS, INDEXES } from "../../target/metadata-certificate/online.ts";
import { metadataCertificate } from "../../target/metadata-certificate/target.ts";
import { newWriters, oldWriters } from "../../target/metadata-certificate/writers.ts";
import { sleep, waitUntil } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, rollBackTo, withClient } from "./support.ts";

const DATABASE = "nf_test_target_metadata_certificate_online";
const ORIGINAL = "nf_test_target_metadata_certificate_original";
const STEPS = [columns, indexes, keys, validation];

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, metadataCertificate.migrations, metadataCertificate.before);
  await metadataCertificate.seed(url, 1000);
  db = knex({ client: "pg", connection: url });
});
afterEach(() => db.destroy());
afterAll(async () => {
  await dropTargetDatabase(DATABASE);
  await dropTargetDatabase(ORIGINAL);
});

const schema = () => withClient(url, readSchema);
const metadata = async () => (await schema()).resource_metadata!;

const runAll = async () => {
  for (const step of STEPS) await step.up(db);
};

const write = async (client: Client, writers: WriteStatement[], n: number) => {
  for (const { name, sql, params } of writers) {
    expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
  }
};

const disagreeing = async (): Promise<number[]> => {
  const counts: number[] = [];
  for (const { sql } of metadataCertificate.agree) counts.push((await db.raw(sql)).rows[0].n);
  return counts;
};
const agreeing = metadataCertificate.agree.map(() => 0);

/** The keys of the migration that exist, by name, with whether they are validated. */
const addedKeys = async (): Promise<Record<string, boolean>> => {
  const { rows } = await db.raw<{ rows: { name: string; validated: boolean }[] }>(
    `SELECT conname AS name, convalidated AS validated FROM pg_constraint WHERE conname = ANY(?)`,
    [FOREIGN_KEYS.map(({ name }) => name)],
  );
  return Object.fromEntries(rows.map(({ name, validated }) => [name, validated]));
};
const addedIndexes = async (): Promise<Record<string, boolean>> => {
  const { rows } = await db.raw<{ rows: { name: string; valid: boolean }[] }>(
    `SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = ANY(?)`,
    [INDEXES.map(({ name }) => name)],
  );
  return Object.fromEntries(rows.map(({ name, valid }) => [name, valid]));
};
const allOf = (names: { name: string }[]) => Object.fromEntries(names.map(({ name }) => [name, true]));

/** Runs `step` while the app holds `lock` in an open transaction, and lets `use` write meanwhile. */
const whileAppHolds = (lock: string, step: () => Promise<unknown>, use: (client: Client) => Promise<unknown>) =>
  withClient(url, (holder) =>
    withClient(url, async (other) => {
      await holder.query(`BEGIN; ${lock}`);
      const settled = Promise.allSettled([step()]);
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

const keepWriting = async (client: Client, writers: WriteStatement[]) => {
  await client.query("SET lock_timeout = '250ms'");
  for (let n = 1; n <= 10; n++) {
    await write(client, writers, n);
    await sleep(50);
  }
};

describe("the certificate metadata migrations on a running app", () => {
  it("deliver the schema of upstream's migration and destroy nothing", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, "test/judge/originals/metadata-certificate", "latest");
    const original = await withClient(originalUrl, readSchema);

    await migrateTo(url, metadataCertificate.migrations, "latest");

    const rewritten = await schema();
    expect(compareSchemas({ before, original, rewritten })).toEqual({ missing: [], loosened: [], destroyed: [] });
    expect(rewritten.resource_metadata!.columns).toEqual(
      Object.fromEntries(
        Object.entries(original.resource_metadata!.columns).map(([name, column]) => [name, { ...column, number: expect.any(Number) }]),
      ),
    );
    expect(await disagreeing()).toEqual(agreeing);
  });

  it("each run outside a transaction of Knex's", () => {
    for (const step of STEPS) expect(step.config).toEqual({ transaction: false });
  });

  it("let every write of the running release go on while an index build waits for an open transaction", async () => {
    await columns.up(db);

    const outcome = await whileAppHolds("LOCK TABLE resource_metadata IN ROW EXCLUSIVE MODE", () => indexes.up(db), (client) =>
      keepWriting(client, oldWriters),
    );

    expect(outcome).toMatchObject({ status: "fulfilled" });
    expect(await addedIndexes()).toEqual(allOf(INDEXES));
  });

  it("let a certificate be revoked while a key waits for an open transaction on certificates", async () => {
    await columns.up(db);
    await indexes.up(db);

    const outcome = await whileAppHolds("LOCK TABLE certificates IN ROW EXCLUSIVE MODE", () => keys.up(db), (client) =>
      keepWriting(client, oldWriters),
    );

    expect(outcome).toMatchObject({ status: "fulfilled" });
    expect(await addedKeys()).toEqual(Object.fromEntries(FOREIGN_KEYS.map(({ name }) => [name, false])));
  });

  it("let both releases write while the keys are validated", async () => {
    await columns.up(db);
    await indexes.up(db);
    await keys.up(db);

    const outcome = await whileAppHolds("LOCK TABLE resource_metadata IN SHARE UPDATE EXCLUSIVE MODE", () => validation.up(db), (client) =>
      keepWriting(client, newWriters),
    );

    expect(outcome).toMatchObject({ status: "fulfilled" });
    expect(await addedKeys()).toEqual(allOf(FOREIGN_KEYS));
    expect(await disagreeing()).toEqual(agreeing);
  });

  it("refuse to validate metadata of a certificate that does not exist", async () => {
    await columns.up(db);
    await db.raw(`UPDATE resource_metadata SET "certificateId" = gen_random_uuid(), "secretId" = NULL
                  WHERE id = (SELECT id FROM resource_metadata WHERE "secretId" IS NOT NULL LIMIT 1)`);
    // NOT VALID reads no row, so the key is added over the broken one.
    await keys.up(db);

    await expect(validation.up(db)).rejects.toThrow(/violates foreign key constraint/);
  });

  it("finish what an interrupted run left: an invalid index and a key that is not validated", async () => {
    await columns.up(db);
    await indexes.up(db);
    await db.raw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${INDEXES[0]!.name}'::regclass`);
    await db.raw(addForeignKeySql(FOREIGN_KEYS[0]!));

    await migrateTo(url, metadataCertificate.migrations, "latest");

    expect(await addedIndexes()).toEqual(allOf(INDEXES));
    expect(await addedKeys()).toEqual(allOf(FOREIGN_KEYS));
  });

  it("change nothing when they run again after they finished", async () => {
    await runAll();
    const finished = await schema();

    await runAll();

    expect(await schema()).toEqual(finished);
  });

  it("go back, also when repeated, keeping the columns and their data, and both releases write before and after", async () => {
    await migrateTo(url, metadataCertificate.migrations, "latest");
    await withClient(url, (client) => write(client, newWriters, 1));
    const withColumns = await metadata();

    await rollBackTo(url, metadataCertificate.migrations, metadataCertificate.before);
    for (const step of [...STEPS].reverse()) await step.down(db);

    const back = await metadata();
    expect(back.columns).toEqual(withColumns.columns);
    expect(await addedIndexes()).toEqual({});
    expect(await addedKeys()).toEqual({});
    await withClient(url, (client) => write(client, oldWriters, 2));
    await migrateTo(url, metadataCertificate.migrations, "latest");
    await withClient(url, (client) => write(client, newWriters, 3));
    expect(await metadata()).toEqual(withColumns);
    expect(await disagreeing()).toEqual(agreeing);
  });
});

describe("the SQL of the migrations", () => {
  it("quotes every identifier", () => {
    expect(createIndexSql({ name: 'we"ird', column: "certificateId" })).toBe(
      `CREATE INDEX CONCURRENTLY "we""ird" ON "resource_metadata" ("certificateId")`,
    );
    const sql = addForeignKeySql({ name: "o'key", columns: ["a", "b"], table: "t", references: ["id", "createdAt"] });
    expect(sql).toContain(`conname = 'o''key'`);
    expect(sql).toContain(`ADD CONSTRAINT "o'key" FOREIGN KEY ("a", "b")`);
    expect(sql).toContain(`REFERENCES "t" ("id", "createdAt") ON DELETE CASCADE NOT VALID`);
  });
});
