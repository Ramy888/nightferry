import { knex, type Knex } from "knex";
import { Client } from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { runBackfill } from "../../src/backfill/backfill.ts";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import { startWriters, type WriterStats, type WriteStatement } from "../../src/rehearsal/writers.ts";
import * as contract from "../../target/certificate-policy-rename/contract/20260201000000_drop-certificate-template-names.ts";
import * as migration from "../../target/certificate-policy-rename/migrations/20260112182952_rename-certificate-template-to-certificate-policy.ts";
import { urlOf, withShortLocks } from "../../target/certificate-policy-rename/online.ts";
import { certificatePolicyRename as target } from "../../target/certificate-policy-rename/target.ts";
import { migrateTo } from "../../target/migrate.ts";
import { idOf } from "../../target/seeding.ts";
import { dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_target_policy_online";
const ORIGINAL_DATABASE = "nf_test_target_policy_original";
const ROWS = 1200;
const TEMPLATES = "pki_certificate_templates_v2";
const POLICIES = "pki_certificate_policies";

let url: string;

async function withKnex(use: (db: Knex) => Promise<unknown>): Promise<void> {
  const db = knex({ client: "pg", connection: url });
  try {
    await use(db);
  } finally {
    await db.destroy();
  }
}

const up = () => withKnex(migration.up);

async function ask(sql: string, values: unknown[] = []): Promise<Record<string, unknown>[]> {
  return (await withClient(url, (client) => client.query<Record<string, unknown>>(sql, values))).rows;
}

const errorsOf = (stats: Record<string, WriterStats>) => Object.entries(stats).filter(([, { errors }]) => Object.keys(errors).length > 0);

/** How many rows differ between the old names and the new ones. */
const DIFFERENCES = `
  SELECT (SELECT count(*)::int FROM ${TEMPLATES} t FULL JOIN ${POLICIES} p ON p.id = t.id WHERE to_jsonb(t) IS DISTINCT FROM to_jsonb(p)) AS policies,
         (SELECT count(*)::int FROM pki_certificate_profiles WHERE "certificatePolicyId" IS DISTINCT FROM "certificateTemplateId") AS profiles`;

const expectInStep = async () => expect(await ask(DIFFERENCES)).toEqual([{ policies: 0, profiles: 0 }]);

async function sendAll(writers: WriteStatement[]): Promise<void> {
  await withClient(url, async (client) => {
    for (const { name, sql, params } of writers) expect((await client.query(sql, params?.(7))).rowCount, name).toBe(1);
  });
}

/** Stops the second batch of the backfill that goes by `list`. Returns what lets it go on. */
async function pullThePlug(list: string): Promise<() => Promise<unknown>> {
  // Makes the table of the backfills, so that it can have a trigger.
  await ask("CREATE TABLE numbers (id bigint)");
  await runBackfill({ url, plan: { id: "numbers", table: "numbers", key: "id", set: "id = id", where: "true", batchSize: 1 } });
  await ask(`
    CREATE FUNCTION pull_the_plug() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'plug pulled'; END $$;
    CREATE TRIGGER pull_the_plug BEFORE UPDATE ON nightferry_backfill
      FOR EACH ROW WHEN (NEW.batches = 2 AND NEW.table_name = '${list}') EXECUTE FUNCTION pull_the_plug();`);
  return () => ask("DROP TRIGGER pull_the_plug ON nightferry_backfill");
}

/** Writes to `table` behind the back of the triggers that keep the names in step. */
async function askUnseen(table: string, sql: string, values: unknown[] = []): Promise<void> {
  await ask(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  await ask(sql, values);
  await ask(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
}

const addUnseen = (table: string, name: string) =>
  askUnseen(table, `INSERT INTO ${table} ("projectId", name) VALUES ($1, $2)`, [idOf("project", 1), name]);

const named = (table: string, name: string) => ask(`SELECT name FROM ${table} WHERE name LIKE $1`, [name]);

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, target.migrations, target.before);
  await target.seed(url, ROWS);
});

afterAll(async () => {
  await dropTargetDatabase(DATABASE);
  await dropTargetDatabase(ORIGINAL_DATABASE);
});

describe("the policy rename while the app runs", () => {
  it("fails no write of the running release during it, nor of both releases after it", async () => {
    const running = await startWriters({ url, statements: target.oldWriters, pauseMs: 1 });
    let during: Record<string, WriterStats>;
    try {
      await migrateTo(url, target.migrations, "latest");
    } finally {
      during = await running.stop();
    }
    expect(errorsOf(during)).toEqual([]);

    const prefixed = (release: string, writers: WriteStatement[]) => writers.map((writer) => ({ ...writer, name: `${release}:${writer.name}` }));
    const both = await startWriters({ url, statements: [...prefixed("old", target.oldWriters), ...prefixed("new", target.newWriters)], pauseMs: 0 });
    await both.settle();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(errorsOf(await both.stop())).toEqual([]);
    await expectInStep();
  });

  it("delivers the schema of the original and destroys nothing", async () => {
    const before = await withClient(url, readSchema);
    await up();
    const rewritten = await withClient(url, readSchema);
    const originalUrl = await freshDatabase(ORIGINAL_DATABASE);
    await migrateTo(originalUrl, "test/judge/originals/certificate-policy-rename", "latest");
    const original = await withClient(originalUrl, readSchema);
    expect(compareSchemas({ before, original, rewritten })).toEqual({ missing: [], loosened: [], destroyed: [] });
  });

  it("copies every row as it was, its timestamps too", async () => {
    const templates = `SELECT * FROM ${TEMPLATES} ORDER BY id`;
    const profiles = `SELECT id, "createdAt", "updatedAt" FROM pki_certificate_profiles ORDER BY id`;
    const before = { templates: await ask(templates), profiles: await ask(profiles) };
    await up();
    expect(await ask(`SELECT * FROM ${POLICIES} ORDER BY id`)).toEqual(before.templates);
    expect(await ask(profiles)).toEqual(before.profiles);
    await expectInStep();
  });

  it("goes on after an interruption, with what the app wrote in between", async () => {
    const plugIn = await pullThePlug("certificate_policies_to_copy");
    await expect(up()).rejects.toThrow("plug pulled");
    expect(await ask(`SELECT count(*)::int AS copied FROM ${POLICIES}`)).toEqual([{ copied: 500 }]);

    await sendAll(target.oldWriters);
    const created = await named(TEMPLATES, "created-%");
    expect(created).toHaveLength(1);
    // A template no trigger repeats, so that only the list can bring it over.
    await addUnseen(TEMPLATES, "unseen");
    await plugIn();
    await up();
    expect(await named(POLICIES, "created-%")).toEqual(created);
    expect(await named(POLICIES, "unseen")).toHaveLength(1);
    await expectInStep();

    await addUnseen(TEMPLATES, "unseen after the end");
    await up();
    expect(await named(POLICIES, "unseen after the end")).toHaveLength(1);
    await expectInStep();
  });

  it("fills a profile that came after the list of an interrupted run", async () => {
    const plugIn = await pullThePlug("certificate_profiles_to_fill");
    await expect(up()).rejects.toThrow("plug pulled");
    await askUnseen(
      "pki_certificate_profiles",
      `INSERT INTO pki_certificate_profiles ("projectId", slug, "enrollmentType", "certificateTemplateId") VALUES ($1, 'unseen', 'api', $2)`,
      [idOf("project", 1), idOf("policy", 1)],
    );
    await plugIn();
    await up();
    expect(await ask(`SELECT "certificatePolicyId" AS policy FROM pki_certificate_profiles WHERE slug = 'unseen'`)).toEqual([
      { policy: idOf("policy", 1) },
    ]);
    await expectInStep();
  });

  it("adds each constraint once, however often it runs", async () => {
    const constraints = () =>
      ask(`SELECT conname, pg_get_constraintdef(oid) AS definition, convalidated FROM pg_constraint
           WHERE conrelid IN ('${POLICIES}'::regclass, 'pki_certificate_profiles'::regclass) ORDER BY conname`);
    await up();
    const once = await constraints();
    expect(once.filter(({ conname }) => conname === `${POLICIES}_projectid_foreign`)).toHaveLength(1);
    await up();
    expect(await constraints()).toEqual(once);
  });

  it("waits for a transaction that holds a table, without failing", async () => {
    const holder = new Client({ connectionString: url });
    await holder.connect();
    await holder.query("BEGIN");
    await holder.query(`UPDATE ${TEMPLATES} SET description = 'held' WHERE id = $1`, [idOf("policy", 1)]);
    const migrated = up();
    await new Promise((resolve) => setTimeout(resolve, 400));
    await holder.query("COMMIT");
    await holder.end();
    await migrated;
    expect(await ask(`SELECT description FROM ${POLICIES} WHERE id = $1`, [idOf("policy", 1)])).toEqual([{ description: "held" }]);
  });

  it.each([
    [TEMPLATES, POLICIES],
    [POLICIES, TEMPLATES],
  ])("repeats what is written to %s in %s", async (from, to) => {
    await up();
    const [created] = await ask(`INSERT INTO ${from} ("projectId", name) VALUES ($1, 'mine') RETURNING *`, [idOf("project", 1)]);
    const twin = () => ask(`SELECT * FROM ${to} WHERE id = $1`, [created!.id]);
    expect(await twin()).toEqual([created]);
    const changed = await ask(`UPDATE ${from} SET name = 'renamed', subject = '{"a": 1}' WHERE id = $1 RETURNING *`, [created!.id]);
    expect(await twin()).toEqual(changed);
    await ask(`DELETE FROM ${from} WHERE id = $1`, [created!.id]);
    expect(await twin()).toEqual([]);
  });

  it.each([TEMPLATES, POLICIES])("lets %s be updated while a profile being created holds the keys of both rows", async (table) => {
    await up();
    const id = idOf("policy", 1);
    await withClient(url, async (creating) => {
      await creating.query("BEGIN");
      // What the two foreign key checks of the new profile take.
      for (const parent of [TEMPLATES, POLICIES]) await creating.query(`SELECT 1 FROM ${parent} WHERE id = $1 FOR KEY SHARE`, [id]);
      await withClient(url, async (updating) => {
        await updating.query("SET lock_timeout = '500ms'");
        expect((await updating.query(`UPDATE ${table} SET description = 'changed' WHERE id = $1`, [id])).rowCount).toBe(1);
      });
      await creating.query("COMMIT");
    });
    await expectInStep();
  });

  it("repeats the policy of a profile in the column the other release reads", async () => {
    await up();
    const id = idOf("profile", 3);
    for (const [column, policy] of [["certificateTemplateId", 23], ["certificatePolicyId", 43]] as const) {
      const expected = idOf("policy", policy);
      const rows = await ask(
        `UPDATE pki_certificate_profiles SET "${column}" = $1 WHERE id = $2
         RETURNING "certificateTemplateId" AS template, "certificatePolicyId" AS policy, "updatedAt" > "createdAt" AS touched`,
        [expected, id],
      );
      expect(rows).toEqual([{ template: expected, policy: expected, touched: true }]);
    }
  });

  it("still lets a project be deleted with everything in it", async () => {
    await up();
    const id = idOf("project", 1);
    // Its authorities first: they refuse to go while a profile names them, as at the base.
    await ask(`UPDATE pki_certificate_profiles SET "caId" = NULL WHERE "projectId" = $1`, [id]);
    await ask("DELETE FROM projects WHERE id = $1", [id]);
    expect(await ask(`SELECT count(*)::int AS n FROM ${POLICIES} WHERE "projectId" = $1`, [id])).toEqual([{ n: 0 }]);
    await expectInStep();
  });

  it("rolls back to the old names with what the next release wrote, and can be run again", async () => {
    await up();
    await sendAll(target.newWriters);
    await withKnex(migration.down);
    expect(await ask(`SELECT count(*)::int AS n FROM ${TEMPLATES}`)).toEqual([{ n: ROWS + 1 }]);
    await sendAll(target.oldWriters);
    await withKnex(migration.down);
    await up();
    await expectInStep();
  });

  it("gives the old names what only the new ones hold before it rolls back", async () => {
    await up();
    await addUnseen(POLICIES, "unseen");
    const id = idOf("profile", 3);
    await askUnseen("pki_certificate_profiles", `UPDATE pki_certificate_profiles SET "certificatePolicyId" = $1 WHERE id = $2`, [idOf("policy", 23), id]);
    await withKnex(migration.down);
    expect(await named(TEMPLATES, "unseen")).toHaveLength(1);
    expect(await ask(`SELECT "certificateTemplateId" AS template FROM pki_certificate_profiles WHERE id = $1`, [id])).toEqual([
      { template: idOf("policy", 23) },
    ]);
  });

  it("leaves the next release working once the old names are dropped for good", async () => {
    await up();
    await withKnex(contract.up);
    await sendAll(target.newWriters);
    const [old] = await ask(`SELECT to_regclass('${TEMPLATES}') AS templates,
      (SELECT count(*)::int FROM information_schema.columns
       WHERE table_name = 'pki_certificate_profiles' AND column_name = 'certificateTemplateId') AS columns`);
    expect(old).toEqual({ templates: null, columns: 0 });
    await withKnex(contract.up);
    await sendAll(target.newWriters);
  });

  it("builds the old names again from the new ones, for both releases", async () => {
    const schema = () => withClient(url, readSchema);
    const profiles = `SELECT id, "certificatePolicyId", "updatedAt" FROM pki_certificate_profiles ORDER BY id`;
    await up();
    const before = await schema();
    await withKnex(contract.up);
    await sendAll(target.newWriters);
    const kept = { policies: await ask(`SELECT * FROM ${POLICIES} ORDER BY id`), profiles: await ask(profiles) };

    await withKnex(contract.down);
    expect(await ask(`SELECT * FROM ${POLICIES} ORDER BY id`)).toEqual(kept.policies);
    expect(await ask(profiles)).toEqual(kept.profiles);
    await expectInStep();
    // It does report the old names as destroyed, because the contract dropped them before they were built again.
    expect(compareSchemas({ before, original: before, rewritten: await schema() })).toMatchObject({ missing: [], loosened: [] });

    await sendAll([...target.oldWriters, ...target.newWriters]);
    await withKnex(contract.down);
    await up();
    await expectInStep();
  });

  it("refuses to drop the only names there are", async () => {
    await expect(withKnex(contract.up)).rejects.toThrow(`${POLICIES} and certificatePolicyId have to exist`);
    await up();
    await withKnex(contract.up);
    await expect(withKnex(migration.down)).rejects.toThrow(`${TEMPLATES} and certificateTemplateId have to exist`);
    await sendAll(target.newWriters);
  });
});

describe("withShortLocks", () => {
  it("gives up after its last attempt, and at once on an error that is not about a lock", async () => {
    const holder = new Client({ connectionString: url });
    await holder.connect();
    await holder.query("BEGIN");
    await holder.query(`LOCK TABLE ${TEMPLATES}`);
    let calls = 0;
    const run = (sql: string) =>
      withKnex((db) =>
        withShortLocks(
          db,
          (trx) => {
            calls++;
            return trx.raw(sql);
          },
          2,
        ),
      );
    await expect(run(`SELECT 1 FROM ${TEMPLATES}`)).rejects.toMatchObject({ code: "55P03" });
    expect(calls).toBe(2);
    await expect(run("SELECT 1 FROM nowhere")).rejects.toMatchObject({ code: "42P01" });
    expect(calls).toBe(3);
    await holder.end();
  });
});

describe("urlOf", () => {
  it("gives back the address Knex was given", async () => {
    const address = new URL("postgres://127.0.0.1:5433/some%20where?application_name=night");
    address.username = "me";
    address.password = "a&b/c@d";
    const db = knex({ client: "pg", connection: address.toString() });
    const client = new Client({ connectionString: urlOf(db) });
    expect(client).toMatchObject({ user: "me", password: "a&b/c@d", host: "127.0.0.1", port: 5433, database: "some where" });
    expect(new URL(urlOf(db)).searchParams.get("application_name")).toBe("night");
    await db.destroy();
  });
});
