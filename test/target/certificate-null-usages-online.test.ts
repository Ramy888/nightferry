import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import * as contract from "../../target/certificate-null-usages/contract/20260831165248_drop-null-usages-trigger.ts";
import * as migration from "../../target/certificate-null-usages/migrations/20260831165247_certificates-remove-null-extended-key-usages.ts";
import { TRIGGER } from "../../target/certificate-null-usages/online.ts";
import { certificateNullUsages } from "../../target/certificate-null-usages/target.ts";
import { newWriters, oldWriters } from "../../target/certificate-null-usages/writers.ts";
import { migrateTo } from "../../target/migrate.ts";
import { sleep, waitUntil } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_target_certificate_null_usages_online";
const ORIGINAL = "nf_test_target_certificate_null_usages_original";
const SAME = { missing: [], loosened: [], destroyed: [] };
const NONE = [0, 0];
const BROKEN = `array_position("extendedKeyUsages", NULL::text) IS NOT NULL`;

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, certificateNullUsages.migrations, certificateNullUsages.before);
  // More certificates than one batch takes.
  await certificateNullUsages.seed(url, 5000);
  db = knex({ client: "pg", connection: url });
});
afterEach(() => db.destroy());
afterAll(async () => {
  await dropTargetDatabase(DATABASE);
  await dropTargetDatabase(ORIGINAL);
});

const schema = () => withClient(url, readSchema);

const write = async (client: Client, writers: WriteStatement[], n: number) => {
  for (const { name, sql, params } of writers) {
    expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
  }
};

const sendWith = (writers: WriteStatement[], n: number) => withClient(url, (client) => write(client, writers, n));

/** What the target's agree queries about usages count. */
const disagreeing = async (): Promise<number[]> => {
  const counts: number[] = [];
  for (const { sql } of certificateNullUsages.agree.slice(0, 2)) counts.push((await db.raw(sql)).rows[0].n);
  return counts;
};

const triggerNames = async (): Promise<string[]> =>
  (await db.raw(`SELECT tgname FROM pg_trigger WHERE tgname = ?`, [TRIGGER])).rows.map(({ tgname }: { tgname: string }) => tgname);

const usagesOf = async (commonName: string): Promise<unknown> =>
  (await db.raw(`SELECT "extendedKeyUsages" FROM certificates WHERE "commonName" = ?`, [commonName])).rows[0]?.extendedKeyUsages;

const snapshot = async () => (await db.raw(`SELECT "id", "extendedKeyUsages", "updatedAt" FROM certificates ORDER BY "id"`)).rows;

/** Puts empty elements back without the trigger, as rows from before the migration had them. */
const breakUsages = (where: string) =>
  db.transaction(async (trx) => {
    await trx.raw("SET LOCAL session_replication_role = replica");
    await trx.raw(`UPDATE certificates SET "extendedKeyUsages" = array_prepend(NULL::text, "extendedKeyUsages") WHERE (${where}) AND "extendedKeyUsages" IS NOT NULL`);
  });

// Another transaction holds ROW EXCLUSIVE on certificates, as a write of the app does, until `use` has written.
const whileTableIsLocked = (use: (client: Client) => Promise<unknown>) =>
  withClient(url, (holder) =>
    withClient(url, async (other) => {
      await holder.query("BEGIN; LOCK TABLE certificates IN ROW EXCLUSIVE MODE");
      const settled = Promise.allSettled([migration.up(db)]);
      try {
        await waitUntil("the migration to wait for a lock on certificates", async () => {
          const { rowCount } = await other.query(
            `SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'relation'`,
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

describe("the null usages migration on a running app", () => {
  it("delivers everything upstream's migration does, and the contract step takes none of it away", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, "test/judge/originals/certificate-null-usages", "latest");
    const original = await withClient(originalUrl, readSchema);

    await migrateTo(url, certificateNullUsages.migrations, "latest");
    expect(compareSchemas({ before, original, rewritten: await schema() })).toEqual(SAME);

    await contract.up(db);
    expect(compareSchemas({ before, original, rewritten: await schema() })).toEqual(SAME);
  });

  it("cleans every certificate, over several batches, keeping the other usages in their order", async () => {
    expect(await disagreeing()).not.toEqual(NONE);

    await migration.up(db);

    expect(await triggerNames()).toEqual([TRIGGER]);
    expect(await disagreeing()).toEqual(NONE);
    expect(await usagesOf("api-44.example.com")).toEqual(["clientAuth", "serverAuth"]);
    expect(await usagesOf("api-24.example.com")).toEqual([]);
    expect(await usagesOf("api-1.example.com")).toBeNull();
  });

  it("finishes the certificates that an interrupted run left broken", async () => {
    await migration.up(db);
    await breakUsages(`"commonName" LIKE 'api-4%'`);
    expect(await disagreeing()).not.toEqual(NONE);

    await migration.up(db);

    expect(await disagreeing()).toEqual(NONE);
  });

  it("lets the running release write while it waits for a long transaction", async () => {
    const outcome = await whileTableIsLocked(async (client) => {
      await client.query("SET lock_timeout = '250ms'");
      // Long enough for the migration to queue for its lock again.
      for (let n = 1; n <= 20; n++) {
        await write(client, oldWriters, n);
        await sleep(50);
      }
    });

    expect(outcome).toMatchObject({ status: "fulfilled" });
    expect(await disagreeing()).toEqual(NONE);
  });

  it("changes nothing when it runs again after it finished", async () => {
    await migration.up(db);
    const finished = await snapshot();

    await migration.up(db);

    expect(await snapshot()).toEqual(finished);
  });

  it("does nothing on a table without the column", async () => {
    await db.raw(`ALTER TABLE certificates RENAME COLUMN "extendedKeyUsages" TO "usages"`);

    await migration.up(db);

    expect(await triggerNames()).toEqual([]);
  });

  it("goes back without losing a usage, also when repeated, and the running release goes on", async () => {
    await migration.up(db);
    const kept = await snapshot();

    await migration.down(db);
    await migration.down(db);

    expect(await triggerNames()).toEqual([]);
    expect(await snapshot()).toEqual(kept);
    await sendWith(oldWriters, 1);
    await migration.up(db);
    expect(await disagreeing()).toEqual(NONE);
  });
});

describe("the two releases side by side", () => {
  beforeEach(() => migration.up(db));

  it("both write, and every agree query answers 0", async () => {
    for (const n of [1, 2, 3]) {
      await sendWith(oldWriters, n);
      await sendWith(newWriters, n);
    }

    expect(await disagreeing()).toEqual(NONE);
  });

  it("takes an empty element out of what a release writes, and leaves missing usages missing", async () => {
    await db.raw(`UPDATE certificates SET "extendedKeyUsages" = ARRAY['serverAuth', NULL]::text[] WHERE "commonName" = 'api-2.example.com'`);
    await db.raw(`UPDATE certificates SET "extendedKeyUsages" = NULL WHERE "commonName" = 'api-5.example.com'`);

    expect(await usagesOf("api-2.example.com")).toEqual(["serverAuth"]);
    expect(await usagesOf("api-5.example.com")).toBeNull();
    expect((await db.raw(`SELECT count(*)::int AS n FROM certificates WHERE ${BROKEN}`)).rows[0]).toEqual({ n: 0 });
  });
});

describe("the contract step", () => {
  beforeEach(() => migration.up(db));

  it("drops the trigger and leaves the usages clean", async () => {
    await contract.up(db);
    await contract.up(db);

    expect(await triggerNames()).toEqual([]);
    expect(await disagreeing()).toEqual(NONE);
    await sendWith(oldWriters, 1);
  });

  it("brings the trigger back without rewriting a certificate, also when repeated", async () => {
    await contract.up(db);
    await db.raw(`UPDATE certificates SET "extendedKeyUsages" = ARRAY[NULL]::text[] WHERE "commonName" = 'api-2.example.com'`);
    const written = await snapshot();

    await contract.down(db);
    await contract.down(db);

    expect(await triggerNames()).toEqual([TRIGGER]);
    expect(await snapshot()).toEqual(written);
    await db.raw(`UPDATE certificates SET "extendedKeyUsages" = ARRAY[NULL, 'serverAuth']::text[] WHERE "commonName" = 'api-3.example.com'`);
    expect(await usagesOf("api-3.example.com")).toEqual(["serverAuth"]);
  });

  it("leaves what was written without the trigger to the migration, which cleans it", async () => {
    await contract.up(db);
    await db.raw(`UPDATE certificates SET "extendedKeyUsages" = ARRAY[NULL]::text[] WHERE "commonName" = 'api-2.example.com'`);
    await contract.down(db);

    await migration.up(db);

    expect(await usagesOf("api-2.example.com")).toEqual([]);
    expect((await db.raw(`SELECT count(*)::int AS n FROM certificates WHERE ${BROKEN}`)).rows[0]).toEqual({ n: 0 });
  });
});
