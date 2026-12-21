import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import * as contract from "../../target/certificate-policy-rename/contract/20260112182953_drop-certificate-template.ts";
import * as migration from "../../target/certificate-policy-rename/migrations/20260112182952_rename-certificate-template-to-certificate-policy.ts";
import { addColumn, createTable, mirrorInto, NEW, OLD, PROFILE_SYNC } from "../../target/certificate-policy-rename/online.ts";
import { certificatePolicyRename } from "../../target/certificate-policy-rename/target.ts";
import { newWriters, oldWriters } from "../../target/certificate-policy-rename/writers.ts";
import { migrateTo } from "../../target/migrate.ts";
import { sleep, waitUntil } from "../rehearsal/support.ts";
import { byCode, dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_target_certificate_policy_online";
const ORIGINAL = "nf_test_target_certificate_policy_original";
const TEMPLATES = "pki_certificate_templates_v2";
const POLICIES = "pki_certificate_policies";
const PROFILES = "pki_certificate_profiles";

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, certificatePolicyRename.migrations, certificatePolicyRename.before);
  await certificatePolicyRename.seed(url, 2500);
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

/** What the target's agree queries count, each of which is 0 when the policies and the profiles' links are right. */
const disagreeing = async (): Promise<number[]> => {
  const counts: number[] = [];
  for (const { sql } of certificatePolicyRename.agree) counts.push((await db.raw(sql)).rows[0].n);
  return counts;
};
const AGREE = certificatePolicyRename.agree.map(() => 0);

const count = async (sql: string): Promise<number> => (await db.raw(`SELECT count(*)::int AS n FROM (${sql}) AS found`)).rows[0].n;

/** Rows of either table that the other lacks or holds otherwise, and profiles whose two links differ. */
const apart = async () => ({
  tables:
    (await count(`SELECT * FROM ${TEMPLATES} EXCEPT SELECT * FROM ${POLICIES}`)) +
    (await count(`SELECT * FROM ${POLICIES} EXCEPT SELECT * FROM ${TEMPLATES}`)),
  links: await count(`SELECT 1 FROM ${PROFILES} WHERE "certificatePolicyId" IS DISTINCT FROM "certificateTemplateId"`),
});

const rows = async (): Promise<Record<string, unknown>[]> =>
  (await db.raw(`SELECT * FROM ${PROFILES} ORDER BY "id"`)).rows;

const triggers = async (table: string): Promise<string[]> =>
  ((await schema())[table]?.triggers ?? []).map(({ definition }) => definition);

const hasTrigger = async (table: string, fn: string) => (await triggers(table)).some((definition) => definition.includes(`${fn}()`));

const policyColumn = async () => (await schema())[PROFILES]!.columns.certificatePolicyId;

const firstPolicy = async (): Promise<string> => (await db.raw(`SELECT "id" FROM ${TEMPLATES} ORDER BY "id" LIMIT 1`)).rows[0].id;

// Another transaction holds ROW EXCLUSIVE on the templates, as a write of the app does, until `use` has written.
const whileAppWrites = (use: (client: Client) => Promise<unknown>) =>
  withClient(url, (holder) =>
    withClient(url, async (other) => {
      await holder.query(`BEGIN; LOCK TABLE ${TEMPLATES} IN ROW EXCLUSIVE MODE`);
      const settled = Promise.allSettled([migration.up(db)]);
      try {
        await waitUntil("the migration to wait for a lock on the templates", async () => {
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

describe("the policy migration on a running app", () => {
  it("delivers everything upstream's migration does and destroys nothing", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, "test/judge/originals/certificate-policy-rename", "latest");
    const original = await withClient(originalUrl, readSchema);

    await migrateTo(url, certificatePolicyRename.migrations, "latest");

    expect(compareSchemas({ before, original, rewritten: await schema() })).toEqual({ missing: [], loosened: [], destroyed: [] });
  });

  it("copies every template and every link over several batches, and keeps when the profiles were updated", async () => {
    const before = await rows();

    await migration.up(db);

    expect(await disagreeing()).toEqual(AGREE);
    expect(await apart()).toEqual({ tables: 0, links: 0 });
    expect(await count(`SELECT 1 FROM ${POLICIES}`)).toBe(2500);
    expect((await rows()).map(({ updatedAt }) => updatedAt)).toEqual(before.map(({ updatedAt }) => updatedAt));
  });

  it("finishes a run that was interrupted after the table was created", async () => {
    await createTable(db, OLD, NEW);
    await withClient(url, (client) => write(client, oldWriters, 1));

    await migration.up(db);

    expect(await disagreeing()).toEqual(AGREE);
    expect(await apart()).toEqual({ tables: 0, links: 0 });
  });

  it("finishes a run that was interrupted after the column was added", async () => {
    await migration.up(db);
    await migration.down(db);
    await createTable(db, OLD, NEW);
    // As far as a copy came before it was stopped.
    await db.transaction(async (trx) => {
      await trx.raw("SET LOCAL certificate_policy.copying = 'on'");
      await trx.raw(`INSERT INTO ${POLICIES} SELECT * FROM ${TEMPLATES} ORDER BY "id" LIMIT 10`);
    });
    await addColumn(db, NEW);

    await migration.up(db);

    expect(await disagreeing()).toEqual(AGREE);
    expect(await apart()).toEqual({ tables: 0, links: 0 });
    expect(await policyColumn()).toMatchObject({ nullable: false });
  });

  it("validates a key and makes the column required when an interrupted run left them unvalidated", async () => {
    await migration.up(db);
    await db.raw(`ALTER TABLE ${PROFILES} ALTER COLUMN "certificatePolicyId" DROP NOT NULL`);
    await db.raw(`ALTER TABLE ${PROFILES} DROP CONSTRAINT pki_certificate_profiles_certificatepolicyid_foreign`);
    await db.raw(`ALTER TABLE ${PROFILES} ADD CONSTRAINT pki_certificate_profiles_certificatepolicyid_foreign
                  FOREIGN KEY ("certificatePolicyId") REFERENCES ${POLICIES} ("id") NOT VALID`);
    await db.raw(`ALTER TABLE ${PROFILES} ADD CONSTRAINT pki_certificate_profiles_certificatepolicyid_not_null
                  CHECK ("certificatePolicyId" IS NOT NULL) NOT VALID`);

    await migration.up(db);

    const { columns, constraints } = (await schema())[PROFILES]!;
    expect(columns.certificatePolicyId).toMatchObject({ nullable: false });
    expect(constraints.filter(({ kind }) => kind === "check").map(({ definition }) => definition)).not.toContainEqual(
      expect.stringContaining("certificatePolicyId"),
    );
    expect(constraints.filter(({ definition }) => definition.includes('("certificatePolicyId")'))).toEqual([
      expect.objectContaining({ validated: true }),
    ]);
  });

  it("lets the running release write while it waits for a long transaction on the templates", async () => {
    const outcome = await whileAppWrites(async (client) => {
      await client.query("SET lock_timeout = '250ms'");
      // Long enough for the migration to queue for its lock again.
      for (let n = 1; n <= 20; n++) {
        await write(client, oldWriters, n);
        await sleep(50);
      }
    });

    expect(outcome).toMatchObject({ status: "fulfilled" });
    expect(await disagreeing()).toEqual(AGREE);
    expect(await apart()).toEqual({ tables: 0, links: 0 });
  });

  it("changes nothing when it runs again after it finished", async () => {
    await migration.up(db);
    const finished = { schema: await schema(), rows: await rows() };

    await migration.up(db);

    expect({ schema: await schema(), rows: await rows() }).toEqual(finished);
  });

  it("goes back to the old shape, also when repeated, and the running release goes on", async () => {
    const base = await schema();
    await migration.up(db);
    await sendBoth(1);

    await migration.down(db);
    await migration.down(db);

    const after = await schema();
    expect(Object.keys(after).sort(byCode)).toEqual(Object.keys(base).sort(byCode));
    expect(compareSchemas({ before: base, original: base, rewritten: after })).toEqual({ missing: [], loosened: [], destroyed: [] });
    expect(await count(`SELECT 1 FROM ${TEMPLATES} WHERE "name" LIKE 'created-%'`)).toBe(2);
    await withClient(url, (client) => write(client, oldWriters, 2));

    await migration.up(db);
    expect(await apart()).toEqual({ tables: 0, links: 0 });
  });
});

describe("the two releases side by side", () => {
  beforeEach(() => migration.up(db));

  it("both write, and both tables and both links stay equal", async () => {
    for (const n of [1, 2, 3]) await sendBoth(n);

    expect(await disagreeing()).toEqual(AGREE);
    expect(await apart()).toEqual({ tables: 0, links: 0 });
  });

  it("deletes a policy from the other table too, whichever table it is deleted from", async () => {
    const insertUnused = async (table: string, name: string): Promise<string> =>
      (await db.raw(`INSERT INTO ${table} ("projectId", "name") SELECT "projectId", ? FROM ${TEMPLATES} LIMIT 1 RETURNING "id"`, [name]))
        .rows[0].id;
    const ids = [await insertUnused(TEMPLATES, "unused-old"), await insertUnused(POLICIES, "unused-new")];
    expect(await count(`SELECT 1 FROM ${TEMPLATES} JOIN ${POLICIES} USING ("id") WHERE "id" = ANY ('{${ids.join(",")}}')`)).toBe(2);

    await db.raw(`DELETE FROM ${POLICIES} WHERE "id" = ?`, [ids[0]!]);
    await db.raw(`DELETE FROM ${TEMPLATES} WHERE "id" = ?`, [ids[1]!]);

    for (const table of [TEMPLATES, POLICIES]) {
      expect(await count(`SELECT 1 FROM ${table} WHERE "id" = ANY ('{${ids.join(",")}}')`)).toBe(0);
    }
    expect(await apart()).toEqual({ tables: 0, links: 0 });
  });

  it("follows the new link when a release changes both links of a profile", async () => {
    const policy = await firstPolicy();
    const other = (await db.raw(`SELECT "id" FROM ${TEMPLATES} ORDER BY "id" OFFSET 1 LIMIT 1`)).rows[0].id;

    const row = (
      await db.raw(`UPDATE ${PROFILES} SET "certificatePolicyId" = ?, "certificateTemplateId" = ?
                    WHERE "slug" = 'profile-1' RETURNING "certificatePolicyId", "certificateTemplateId"`, [policy, other])
    ).rows[0];

    expect(row).toEqual({ certificatePolicyId: policy, certificateTemplateId: policy });
  });

  it("updates the same policies through both tables at once without a deadlock", async () => {
    const ids = (await db.raw(`SELECT "id" FROM ${TEMPLATES} ORDER BY "id" LIMIT 5`)).rows.map(({ id }: { id: string }) => id);
    const hammer = (table: string) =>
      withClient(url, async (client) => {
        for (let n = 0; n < 200; n++) {
          await client.query(`UPDATE ${table} SET "description" = $1 WHERE "id" = $2`, [`${table} ${n}`, ids[n % ids.length]]);
        }
      });

    await Promise.all([hammer(TEMPLATES), hammer(POLICIES), hammer(TEMPLATES), hammer(POLICIES)]);

    expect(await apart()).toEqual({ tables: 0, links: 0 });
  });

  it("updates a policy through either table while a profile of the next release that uses it is being created", async () => {
    const [create, updateOld, updateNew] = [newWriters[2]!, oldWriters[1]!, newWriters[1]!];
    await withClient(url, (creator) =>
      withClient(url, async (updater) => {
        // The open insert holds FOR KEY SHARE on the policy in both tables, for its two foreign keys.
        await creator.query("BEGIN");
        const { certificatePolicyId } = (await creator.query(create.sql, create.params?.(0))).rows[0];
        await updater.query("SET lock_timeout = '250ms'");
        for (const update of [updateOld, updateNew]) {
          const params = update.params!(0);
          await updater.query(update.sql, [...params.slice(0, -1), certificatePolicyId]);
        }
        await creator.query("COMMIT");
      }),
    );

    expect(await disagreeing()).toEqual(AGREE);
    expect(await apart()).toEqual({ tables: 0, links: 0 });
  });

  it("renames a policy in the other table too, whichever table it is renamed in", async () => {
    const policy = await firstPolicy();
    const name = async (table: string) => (await db.raw(`SELECT "name" FROM ${table} WHERE "id" = ?`, [policy])).rows[0].name;

    for (const [table, renamed] of [[TEMPLATES, "renamed-old"], [POLICIES, "renamed-new"]] as const) {
      await db.raw(`UPDATE ${table} SET "name" = ? WHERE "id" = ?`, [renamed, policy]);
      expect([await name(TEMPLATES), await name(POLICIES)]).toEqual([renamed, renamed]);
    }
    expect(await apart()).toEqual({ tables: 0, links: 0 });
  });

  it("writes into the twin only when it differs", async () => {
    const policy = await firstPolicy();
    const twin = await db.transaction(async (trx) => {
      const update = () => trx.raw(`UPDATE ${TEMPLATES} SET "description" = 'same' WHERE "id" = ?`, [policy]);
      const version = async () => (await trx.raw(`SELECT ctid::text AS v FROM ${POLICIES} WHERE "id" = ?`, [policy])).rows[0].v;
      const first = await version();
      await update();
      const changed = await version();
      // In the same transaction now() and so updatedAt stay the same: the twin already holds every value.
      await update();
      return { first, changed, again: await version() };
    });

    expect(twin.changed).not.toBe(twin.first);
    expect(twin.again).toBe(twin.changed);
    expect(await apart()).toEqual({ tables: 0, links: 0 });
  });
});

describe("the contract step", () => {
  beforeEach(() => migration.up(db));

  it("drops the old table, column and triggers; the next release goes on while the running one no longer can", async () => {
    await contract.up(db);
    await contract.up(db);

    const after = await schema();
    expect(after[TEMPLATES]).toBeUndefined();
    expect(after[PROFILES]!.columns.certificateTemplateId).toBeUndefined();
    expect(await triggers(POLICIES)).toEqual([expect.stringContaining("on_update_timestamp()")]);
    expect(await hasTrigger(PROFILES, PROFILE_SYNC)).toBe(false);
    await withClient(url, async (client) => {
      await write(client, newWriters, 1);
      await expect(client.query(oldWriters[0]!.sql, oldWriters[0]!.params?.(2))).rejects.toMatchObject({ code: "42P01" });
    });
    expect(await disagreeing()).toEqual(AGREE);
  });

  it("brings the old shape back, and the running release goes on", async () => {
    await sendBoth(1);
    await contract.up(db);
    await withClient(url, (client) => write(client, newWriters, 2));

    await contract.down(db);
    await contract.down(db);

    expect(await hasTrigger(TEMPLATES, mirrorInto(POLICIES))).toBe(true);
    expect((await schema())[PROFILES]!.columns.certificateTemplateId).toMatchObject({ nullable: false });
    await withClient(url, (client) => write(client, oldWriters, 3));
    expect(await disagreeing()).toEqual(AGREE);
    expect(await apart()).toEqual({ tables: 0, links: 0 });
  });
});
