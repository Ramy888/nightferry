import { fileURLToPath } from "node:url";
import { knex, type Knex } from "knex";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareSchemas, readSchema, type Schema } from "../../src/judge/schema.ts";
import { relfilenodes } from "../../src/rehearsal/locks.ts";
import { migrateTo } from "../../target/migrate.ts";
import * as baseMigration from "../../target/secret-version-redaction/migrations/20260205000000_base.ts";
import * as onlineMigration from "../../target/secret-version-redaction/migrations/20260205204147_redact-secret-version-values.ts";
import { secretVersionRedaction } from "../../target/secret-version-redaction/target.ts";
import { sleep, waitUntilBlocked } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, rollBackTo, withClient } from "./support.ts";

const { migrations, before, migration, seed, oldWriters, newWriters } = secretVersionRedaction;
const ORIGINALS = fileURLToPath(new URL("../judge/originals/secret-version-redaction", import.meta.url));
const ONLINE = `${PREFIX}redaction_online`;
const ORIGINAL = `${PREFIX}redaction_original`;
const VERSIONS = "secret_versions_v2";
const PARENT_KEY = "secret_versions_v2_parentversionid_foreign";
const UNVALIDATE = `UPDATE pg_constraint SET convalidated = false WHERE conname = '${PARENT_KEY}'`;
const NOTHING = { missing: [], loosened: [], destroyed: [] };

// Knex loads a directory with Node's own `import`, which the coverage report does not see. It gets the modules from here instead.
const modules = new Map<string, Knex.Migration>([
  [`${before}.ts`, baseMigration],
  [`${migration}.ts`, onlineMigration],
]);
const migrationSource: Knex.MigrationSource<string> = {
  getMigrations: async () => [...modules.keys()],
  getMigrationName: (name) => name,
  getMigration: async (name) => modules.get(name)!,
};

let url: string;
let base: Schema;
let original: Schema;

async function withKnex<T>(use: (db: Knex) => Promise<T>): Promise<T> {
  const db = knex({ client: "pg", connection: url });
  try {
    return await use(db);
  } finally {
    await db.destroy();
  }
}

const migrateOnline = () => withKnex((db) => db.migrate.latest({ migrationSource }));
const rollBackOnline = () => withKnex((db) => db.migrate.down({ migrationSource }));

const schemaOf = (database: string) => withClient(database, readSchema);
const stateOfRows = () =>
  withClient(url, async (client) => ({
    files: await relfilenodes(client),
    rows: (await client.query(`SELECT *, xmin::text FROM secret_versions_v2 ORDER BY id`)).rows,
  }));

const sendNewWrites = () =>
  withClient(url, async (client) => {
    for (const { name, sql, params } of newWriters) {
      expect((await client.query(sql, params?.(1))).rowCount, name).toBe(1);
    }
  });

const forgetMigration = () =>
  withClient(url, (client) => client.query("DELETE FROM knex_migrations WHERE name = $1", [`${migration}.ts`]));

async function expectDelivered(): Promise<void> {
  expect(compareSchemas({ before: base, original, rewritten: await schemaOf(url) })).toEqual(NOTHING);
}

/** Sends the running release's inserts until `work` is over; each fails when a lock holds it up for 250 ms. */
async function writeDuring(work: Promise<unknown>): Promise<number> {
  const progress = { over: false };
  const settled = work.then(
    () => (progress.over = true),
    () => (progress.over = true),
  );
  const { sql, params } = oldWriters[0]!;
  const written = await withClient(url, async (client) => {
    await client.query("SET lock_timeout = '250ms'");
    let n = 0;
    while (!progress.over) await client.query(sql, params!(++n));
    return n;
  });
  await settled;
  return written;
}

describe("the online rewrite of secret-version-redaction", () => {
  beforeAll(async () => {
    url = await freshDatabase(ONLINE);
    await migrateTo(url, migrations, before);
    await seed(url, 1000);
    base = await schemaOf(url);

    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, ORIGINALS, "latest");
    original = await schemaOf(originalUrl);
  });

  afterAll(async () => {
    await dropTargetDatabase(ONLINE);
    await dropTargetDatabase(ORIGINAL);
  });

  it("gives up on a lock it cannot get without holding up writes, and finishes when it is run again", async () => {
    await withClient(url, async (holder) => {
      await holder.query("BEGIN");
      await holder.query("INSERT INTO users DEFAULT VALUES");
      const failure = expect(migrateOnline()).rejects.toMatchObject({ code: "55P03" });
      expect(await writeDuring(failure)).toBeGreaterThan(0);
      await failure;
      await holder.query("ROLLBACK");
    });
    const stopped = compareSchemas({ before: base, original, rewritten: await schemaOf(url) });
    expect(stopped.missing).toEqual([expect.stringContaining('FOREIGN KEY ("redactedByUserId")')]);

    await migrateOnline();
    await expectDelivered();
  });

  it("repairs an index whose build was interrupted and validates a key that was only added", async () => {
    await forgetMigration();
    await withClient(url, async (client) => {
      await client.query(
        `UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'secret_versions_v2_parentversionid_index'::regclass`,
      );
      await client.query(UNVALIDATE);
    });
    expect(compareSchemas({ before: base, original, rewritten: await schemaOf(url) }).missing).toHaveLength(2);

    await migrateOnline();
    await expectDelivered();
  });

  it("lets writes through while it holds the lock of a validation", async () => {
    await withClient(url, async (validator) => {
      await validator.query("BEGIN");
      await validator.query(UNVALIDATE);
      await validator.query(`ALTER TABLE ${VERSIONS} VALIDATE CONSTRAINT "${PARENT_KEY}"`);
      const { rows } = await validator.query(
        `SELECT mode FROM pg_locks WHERE pid = pg_backend_pid() AND relation = '${VERSIONS}'::regclass AND mode LIKE '%Exclusive%'`,
      );
      expect(rows).toEqual([{ mode: "ShareUpdateExclusiveLock" }]);
      expect(await writeDuring(sleep(100))).toBeGreaterThan(0);
      await validator.query("ROLLBACK");
    });
  });

  it("tries a validation again that could not get its lock, without holding up writes", async () => {
    await forgetMigration();
    await withClient(url, async (holder) => {
      await holder.query(UNVALIDATE);
      await holder.query("BEGIN");
      await holder.query(`LOCK TABLE ${VERSIONS} IN SHARE UPDATE EXCLUSIVE MODE`);
      const migrated = migrateOnline();
      const release = async () => {
        await waitUntilBlocked(url, 1500);
        // Past the 2 s lock timeout of the first attempt.
        await sleep(700);
        await holder.query("ROLLBACK");
      };
      const finished = Promise.all([migrated, release()]);
      expect(await writeDuring(finished)).toBeGreaterThan(0);
      await finished;
    });
    await expectDelivered();
  });

  it("reports a connection lost during a validation, and finishes when it is run again", async () => {
    await forgetMigration();
    await withClient(url, async (holder) => {
      await holder.query(UNVALIDATE);
      await holder.query("BEGIN");
      await holder.query(`LOCK TABLE ${VERSIONS} IN SHARE UPDATE EXCLUSIVE MODE`);
      const failure = expect(migrateOnline()).rejects.toMatchObject({ code: "57P01" });
      const cut = async () => {
        await waitUntilBlocked(url, 50);
        await holder.query(
          `SELECT pg_terminate_backend(pid) FROM pg_locks WHERE NOT granted AND relation = '${VERSIONS}'::regclass
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        );
      };
      await Promise.all([failure, cut()]);
      await holder.query("ROLLBACK");
    });

    await migrateOnline();
    await expectDelivered();
  });

  it.each([
    ["up", onlineMigration.up],
    ["down", onlineMigration.down],
  ])("refuses to run %s inside a transaction", async (_, run) => {
    await withKnex((db) => expect(db.transaction((trx) => run(trx))).rejects.toThrow("outside a transaction"));
    await expectDelivered();
  });

  it("rolls back without dropping a column or touching a row, and migrates again", async () => {
    await sendNewWrites();
    const migrated = await schemaOf(url);
    const rowsBefore = await stateOfRows();

    await rollBackOnline();
    expect(await schemaOf(url)).toEqual({
      ...base,
      [VERSIONS]: { ...base[VERSIONS], columns: migrated[VERSIONS]!.columns },
    });
    expect((await stateOfRows()).rows).toEqual(rowsBefore.rows);

    await migrateOnline();
    await expectDelivered();
    expect(await stateOfRows()).toEqual(rowsBefore);
  });

  it("lets the next release write after a rollback", async () => {
    await rollBackTo(url, migrations, before);
    await sendNewWrites();
  });
});
