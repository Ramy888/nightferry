import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import * as contract from "../../target/certificate-project/contract/20250429203305_drop-certificate-project-sync.ts";
import * as migration from "../../target/certificate-project/migrations/20250429203304_certificates-ca-relation-removal.ts";
import { SYNC } from "../../target/certificate-project/online.ts";
import { certificateProject } from "../../target/certificate-project/target.ts";
import { newWriters, oldWriters } from "../../target/certificate-project/writers.ts";
import { migrateTo } from "../../target/migrate.ts";
import { sleep, waitUntil } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_target_certificate_project_online";
const ORIGINAL = "nf_test_target_certificate_project_original";
const KEY = "certificates_projectid_foreign";

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, certificateProject.migrations, certificateProject.before);
  await certificateProject.seed(url, 2500);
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

const sendBoth = (n: number) =>
  withClient(url, async (client) => {
    await write(client, oldWriters, n);
    await write(client, newWriters, n);
  });

/** What the target's agree queries count: certificates without a project, and ones outside their authority's. */
const disagreeing = async (): Promise<number[]> => {
  const counts: number[] = [];
  for (const { sql } of certificateProject.agree) counts.push((await db.raw(sql)).rows[0].n);
  return counts;
};

const projects = async (): Promise<Record<string, unknown>[]> =>
  (await db.raw(`SELECT "id", "projectId" FROM certificates ORDER BY "id"`)).rows;

const PROJECT_KEY = 'FOREIGN KEY ("projectId")';

const keyValidated = async () =>
  (await schema())
    .certificates!.constraints.filter(({ definition }) => definition.startsWith(PROJECT_KEY))
    .map(({ validated }) => validated);

/** Whether `certificates` has the trigger that keeps the project in step with the authority. */
const hasSync = async () => (await schema()).certificates!.triggers.some(({ definition }) => definition.includes(`${SYNC}()`));

// A certificate that no authority issued, as upstream's unfinished import wrote, before the migration.
const insertAuthorityLess = () =>
  db.raw(
    `INSERT INTO certificates ("status", "serialNumber", "friendlyName", "commonName", "notBefore", "notAfter")
     VALUES ('active', 'authority-less', 'imported', 'imported', now(), now() + INTERVAL '1 day') RETURNING "id"`,
  );

const projectOf = async (serialNumber: string): Promise<string | null> =>
  (await db.raw(`SELECT "projectId" FROM certificates WHERE "serialNumber" = ?`, [serialNumber])).rows[0].projectId;

const firstRow = async (sql: string, bindings: string[] = []): Promise<Record<string, string>> =>
  (await db.raw(sql, bindings)).rows[0];

// Another transaction holds ROW EXCLUSIVE on certificates, as a write of the app does, until `use` has written.
const whileAppWrites = (use: (client: Client) => Promise<unknown>) =>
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

describe("the project migration on a running app", () => {
  it("delivers everything upstream's migration does and destroys nothing", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, "test/judge/originals/certificate-project", "latest");
    const original = await withClient(originalUrl, readSchema);

    await migrateTo(url, certificateProject.migrations, "latest");

    expect(compareSchemas({ before, original, rewritten: await schema() })).toEqual({
      missing: [],
      loosened: [],
      destroyed: [],
    });
  });

  it("gives every certificate, over several batches, the project of its authority", async () => {
    expect(await hasSync()).toBe(false);

    await migration.up(db);

    expect(await hasSync()).toBe(true);
    expect(await disagreeing()).toEqual([0, 0]);
    expect((await db.raw(`SELECT count(DISTINCT "projectId")::int AS n FROM certificates`)).rows[0].n).toBe(20);
  });

  it("gives a certificate without an authority the first project, so the project can be required", async () => {
    await insertAuthorityLess();
    const first = (await db.raw(`SELECT min("id") AS "id" FROM projects`)).rows[0].id;

    await migration.up(db);

    expect(await projectOf("authority-less")).toBe(first);
    expect((await schema()).certificates!.columns.projectId).toMatchObject({ nullable: false });
    expect(await disagreeing()).toEqual([0, 0]);
  });

  it("leaves the project nullable when there is no project for a certificate without an authority", async () => {
    await db.raw("DELETE FROM projects");
    await insertAuthorityLess();

    await migration.up(db);

    expect(await projectOf("authority-less")).toBeNull();
    const { columns, constraints } = (await schema()).certificates!;
    expect(columns.projectId).toMatchObject({ nullable: true });
    expect(columns.caId).toMatchObject({ nullable: true });
    expect(constraints.filter(({ definition }) => definition.startsWith(PROJECT_KEY)).map(({ validated }) => validated)).toEqual([
      true,
    ]);
  });

  it("lets the running release write while it waits for a long transaction on certificates", async () => {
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

  it("validates a foreign key that an interrupted run left NOT VALID", async () => {
    await migration.up(db);
    await db.raw(`ALTER TABLE certificates DROP CONSTRAINT ${KEY}`);
    await db.raw(
      `ALTER TABLE certificates ADD CONSTRAINT ${KEY} FOREIGN KEY ("projectId") REFERENCES projects (id) ON DELETE CASCADE NOT VALID`,
    );
    expect(await keyValidated()).toEqual([false]);

    await migration.up(db);

    expect(await keyValidated()).toEqual([true]);
  });

  it("makes the project required when an interrupted run left only an unvalidated check", async () => {
    await migration.up(db);
    await db.raw(`ALTER TABLE certificates ALTER COLUMN "projectId" DROP NOT NULL`);
    await db.raw(`ALTER TABLE certificates ADD CONSTRAINT certificates_projectid_not_null CHECK ("projectId" IS NOT NULL) NOT VALID`);

    await migration.up(db);

    const { columns, constraints } = (await schema()).certificates!;
    expect(columns.projectId).toMatchObject({ nullable: false });
    expect(constraints.filter(({ definition }) => definition.startsWith("CHECK"))).toEqual([]);
  });

  it("changes nothing when it runs again after it finished", async () => {
    await migration.up(db);
    const finished = { schema: await schema(), projects: await projects() };

    await migration.up(db);

    expect({ schema: await schema(), projects: await projects() }).toEqual(finished);
  });

  it("goes back without losing a project, also when repeated, and the running release goes on", async () => {
    await migration.up(db);
    await sendBoth(1);
    const kept = await projects();

    await migration.down(db);
    await migration.down(db);

    const { columns, constraints } = (await schema()).certificates!;
    expect(columns.projectId).toMatchObject({ nullable: true });
    expect(constraints.filter(({ definition }) => definition.startsWith(PROJECT_KEY))).toEqual([]);
    expect(await hasSync()).toBe(false);
    expect(await projects()).toEqual(kept);
    await withClient(url, (client) => write(client, oldWriters, 2));

    await migration.up(db);
    expect(await disagreeing()).toEqual([0, 0]);
  });
});

describe("the two releases side by side", () => {
  beforeEach(() => migration.up(db));

  it("both write, and every certificate is in its authority's project", async () => {
    for (const n of [1, 2, 3]) await sendBoth(n);

    expect(await disagreeing()).toEqual([0, 0]);
  });

  it("moves a certificate to the project of its new authority", async () => {
    const moved = await firstRow(`SELECT "id", "projectId" FROM certificates ORDER BY "id" LIMIT 1`);
    const other = await firstRow(`SELECT "id", "projectId" FROM certificate_authorities WHERE "projectId" <> ? LIMIT 1`, [
      moved.projectId!,
    ]);

    const row = await firstRow(`UPDATE certificates SET "caId" = ? WHERE "id" = ? RETURNING "projectId"`, [other.id!, moved.id!]);

    expect(row.projectId).toBe(other.projectId);
  });

  it("gives a certificate written without an authority or a project the first project", async () => {
    const first = (await db.raw(`SELECT min("id") AS "id" FROM projects`)).rows[0].id;

    await insertAuthorityLess();

    expect(await projectOf("authority-less")).toBe(first);
  });

  it("keeps the authority's project over another one a release writes", async () => {
    const cert = await firstRow(`SELECT "id", "caId", "projectId" FROM certificates ORDER BY "id" LIMIT 1`);
    const project = await firstRow(`SELECT "id" FROM projects WHERE "id" <> ? LIMIT 1`, [cert.projectId!]);

    const row = await firstRow(`UPDATE certificates SET "caId" = ?, "projectId" = ? WHERE "id" = ? RETURNING "projectId"`, [
      cert.caId!,
      project.id!,
      cert.id!,
    ]);

    expect(row.projectId).toBe(cert.projectId);
  });
});

describe("the contract step", () => {
  beforeEach(() => migration.up(db));

  it("drops the trigger, and the next release goes on while the running one no longer can", async () => {
    await contract.up(db);
    await contract.up(db);

    expect(await hasSync()).toBe(false);
    await withClient(url, async (client) => {
      await write(client, newWriters, 1);
      await expect(client.query(oldWriters[0]!.sql, oldWriters[0]!.params?.(2))).rejects.toMatchObject({ code: "23502" });
    });
  });

  it("brings the trigger back, and the running release goes on", async () => {
    await contract.up(db);
    expect(await hasSync()).toBe(false);

    await contract.down(db);

    expect(await hasSync()).toBe(true);
    await withClient(url, (client) => write(client, oldWriters, 1));
    expect(await disagreeing()).toEqual([0, 0]);
  });
});
