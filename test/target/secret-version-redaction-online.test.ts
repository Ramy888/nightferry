import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import * as contract from "../../target/secret-version-redaction/contract/20260205204148_drop-secret-version-redaction.ts";
import * as migration from "../../target/secret-version-redaction/migrations/20260205204147_redact-secret-version-values.ts";
import { secretVersionRedaction } from "../../target/secret-version-redaction/target.ts";
import { newWriters, oldWriters } from "../../target/secret-version-redaction/writers.ts";
import { migrateTo } from "../../target/migrate.ts";
import { sleep, waitUntil } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_target_secret_version_redaction_online";
const ORIGINAL = "nf_test_target_secret_version_redaction_original";
const TABLE = "secret_versions_v2";
const ADDED = ["parentVersionId", "isRedacted", "redactedAt", "redactedByUserId"];
const [PARENT_KEY] = migration.FOREIGN_KEYS;

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, secretVersionRedaction.migrations, secretVersionRedaction.before);
  await secretVersionRedaction.seed(url, 1000);
  db = knex({ client: "pg", connection: url });
});
afterEach(() => db.destroy());
afterAll(async () => {
  await dropTargetDatabase(DATABASE);
  await dropTargetDatabase(ORIGINAL);
});

const schema = () => withClient(url, readSchema);
const versions = async () => (await schema())[TABLE]!;

const write = async (client: Client, writers: WriteStatement[], n: number) => {
  for (const { name, sql, params } of writers) {
    expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
  }
};

const sendBoth = (n: number) =>
  withClient(url, async (client) => {
    await write(client, oldWriters, n);
    await write(client, newWriters, n);
  });

/** What the target's agree queries count; every one is 0 when the releases agree. */
const disagreeing = async (): Promise<number[]> => {
  const counts: number[] = [];
  for (const { sql } of secretVersionRedaction.agree) counts.push((await db.raw(sql)).rows[0].n);
  return counts;
};

const redactions = async (): Promise<Record<string, unknown>[]> =>
  (await db.raw(`SELECT "id", "isRedacted", "redactedAt", "redactedByUserId", "parentVersionId" FROM ${TABLE} ORDER BY "id"`))
    .rows;

const keysValidated = async () =>
  (await versions()).constraints
    .filter(({ definition }) => definition.includes("ON DELETE SET NULL"))
    .map(({ validated }) => validated);

const parentIndexes = async () =>
  (await versions()).indexes.filter(({ definition }) => definition.includes(`("parentVersionId")`));

// Another transaction holds ROW EXCLUSIVE on the versions, as a write of the app does, until `use` has written.
const whileAppWrites = (use: (client: Client) => Promise<unknown>) =>
  withClient(url, (holder) =>
    withClient(url, async (other) => {
      await holder.query(`BEGIN; LOCK TABLE ${TABLE} IN ROW EXCLUSIVE MODE`);
      const settled = Promise.allSettled([migration.up(db)]);
      try {
        await waitUntil("the migration to wait for a lock on the versions", async () => {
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

describe("the redaction migration on a running app", () => {
  it("delivers everything upstream's migration does and destroys nothing", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, "test/judge/originals/secret-version-redaction", "latest");
    const original = await withClient(originalUrl, readSchema);

    await migrateTo(url, secretVersionRedaction.migrations, "latest");

    expect(compareSchemas({ before, original, rewritten: await schema() })).toEqual({
      missing: [],
      loosened: [],
      destroyed: [],
    });
  });

  it("leaves every existing version unredacted and without a parent, without writing it", async () => {
    const { rows: before } = await db.raw(`SELECT "id", xmin::text AS xmin FROM ${TABLE} ORDER BY "id"`);

    await migration.up(db);

    const { rows: after } = await db.raw(`SELECT "id", xmin::text AS xmin FROM ${TABLE} ORDER BY "id"`);
    expect(after).toEqual(before);
    expect(await disagreeing()).toEqual([0, 0]);
    expect((await versions()).columns.isRedacted).toMatchObject({ nullable: false, default: "false" });
    expect(await keysValidated()).toEqual([true, true]);
    expect(await parentIndexes()).toMatchObject([{ valid: true }]);
  });

  it("lets the running release write while it waits for a long transaction on the versions", async () => {
    const outcome = await whileAppWrites(async (client) => {
      await client.query("SET lock_timeout = '250ms'");
      // Long enough for the migration to queue for its lock again.
      for (let n = 1; n <= 20; n++) {
        await write(client, oldWriters, n);
        await sleep(50);
      }
    });

    expect(outcome).toMatchObject({ status: "fulfilled" });
    expect(await disagreeing()).toEqual([0, 0]);
  });

  it("finishes what an interrupted run left: the columns alone, and a key NOT VALID", async () => {
    await migration.up(db);
    await migration.down(db);
    await db.raw(
      `ALTER TABLE ${TABLE} ADD CONSTRAINT ${PARENT_KEY!.name} FOREIGN KEY ("parentVersionId")
       REFERENCES ${TABLE} (id) ON DELETE SET NULL NOT VALID`,
    );
    expect(await keysValidated()).toEqual([false]);

    await migration.up(db);

    expect(await keysValidated()).toEqual([true, true]);
    expect(await parentIndexes()).toMatchObject([{ valid: true }]);
  });

  it("changes nothing when it runs again after it finished", async () => {
    await migration.up(db);
    const finished = { schema: await schema(), redactions: await redactions() };

    await migration.up(db);

    expect({ schema: await schema(), redactions: await redactions() }).toEqual(finished);
  });

  it("goes back without losing a redaction, also when repeated, and the running release goes on", async () => {
    await migration.up(db);
    await sendBoth(1);
    const kept = await redactions();

    await migration.down(db);
    await migration.down(db);

    const { columns } = await versions();
    expect(ADDED.filter((column) => column in columns)).toEqual(ADDED);
    expect(await keysValidated()).toEqual([]);
    expect(await parentIndexes()).toEqual([]);
    expect(await redactions()).toEqual(kept);
    await withClient(url, (client) => write(client, oldWriters, 2));

    await migration.up(db);
    expect(await disagreeing()).toEqual([0, 0]);
  });
});

describe("the two releases side by side", () => {
  beforeEach(() => migration.up(db));

  it("both write, and a version is redacted exactly when it says when and by whom", async () => {
    for (const n of [1, 2, 3]) await sendBoth(n);

    expect(await disagreeing()).toEqual([0, 0]);
    const { rows } = await db.raw(`SELECT count(*)::int AS n FROM ${TABLE} WHERE "isRedacted"`);
    expect(rows[0].n).toBe(3);
  });

  it("clears the parent of a version whose parent is deleted", async () => {
    await sendBoth(1);
    const { rows } = await db.raw(`SELECT "id", "parentVersionId" FROM ${TABLE} WHERE "parentVersionId" IS NOT NULL`);
    expect(rows).toHaveLength(1);

    await db.raw(`DELETE FROM ${TABLE} WHERE "id" = ?`, [rows[0].parentVersionId]);

    const { rows: after } = await db.raw(`SELECT "parentVersionId" FROM ${TABLE} WHERE "id" = ?`, [rows[0].id]);
    expect(after).toEqual([{ parentVersionId: null }]);
  });
});

describe("the contract step", () => {
  beforeEach(() => migration.up(db));

  it("drops the columns, also when repeated, and the running release goes on", async () => {
    await sendBoth(1);

    await contract.up(db);
    await contract.up(db);

    const { columns } = await versions();
    expect(ADDED.filter((column) => column in columns)).toEqual([]);
    await withClient(url, (client) => write(client, oldWriters, 2));
  });

  it("brings the columns back, and the next release goes on", async () => {
    await contract.up(db);

    await contract.down(db);

    expect(await keysValidated()).toEqual([true, true]);
    await sendBoth(1);
    expect(await disagreeing()).toEqual([0, 0]);
  });
});
