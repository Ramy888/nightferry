import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareSchemas, readSchema, type Schema } from "../../src/judge/schema.ts";
import { relfilenodes } from "../../src/rehearsal/locks.ts";
import { migrateTo } from "../../target/migrate.ts";
import { secretVersionRedaction } from "../../target/secret-version-redaction/target.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, rollBackTo, withClient } from "./support.ts";

const { migrations, before, migration, seed, oldWriters } = secretVersionRedaction;
const ORIGINALS = fileURLToPath(new URL("../judge/originals/secret-version-redaction", import.meta.url));
const ONLINE = `${PREFIX}redaction_online`;
const ORIGINAL = `${PREFIX}redaction_original`;
const NOTHING = { missing: [], loosened: [], destroyed: [] };

let url: string;
let base: Schema;
let original: Schema;

const schemaOf = (database: string) => withClient(database, readSchema);
const stateOfRows = () =>
  withClient(url, async (client) => ({
    files: await relfilenodes(client),
    rows: (await client.query(`SELECT id, "updatedAt", xmin::text FROM secret_versions_v2 ORDER BY id`)).rows,
  }));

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
      const failure = expect(migrateTo(url, migrations, "latest")).rejects.toMatchObject({ code: "55P03" });
      expect(await writeDuring(failure)).toBeGreaterThan(0);
      await failure;
      await holder.query("ROLLBACK");
    });
    const stopped = compareSchemas({ before: base, original, rewritten: await schemaOf(url) });
    expect(stopped.missing).toEqual([expect.stringContaining('FOREIGN KEY ("redactedByUserId")')]);

    await migrateTo(url, migrations, "latest");
    await expectDelivered();
  });

  it("repairs an index whose build was interrupted and validates a key that was only added", async () => {
    await withClient(url, async (client) => {
      await client.query("DELETE FROM knex_migrations WHERE name = $1", [`${migration}.ts`]);
      await client.query(
        `UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'secret_versions_v2_parentversionid_index'::regclass`,
      );
      await client.query(
        `UPDATE pg_constraint SET convalidated = false WHERE conname = 'secret_versions_v2_parentversionid_foreign'`,
      );
    });
    expect(compareSchemas({ before: base, original, rewritten: await schemaOf(url) }).missing).toHaveLength(2);

    await migrateTo(url, migrations, "latest");
    await expectDelivered();
  });

  it("rolls back to the base and migrates again without touching a row", async () => {
    const rowsBefore = await stateOfRows();

    await rollBackTo(url, migrations, before);
    const rolledBack = await schemaOf(url);
    expect(rolledBack).toEqual(base);

    await migrateTo(url, migrations, "latest");
    await expectDelivered();
    expect(await stateOfRows()).toEqual(rowsBefore);
  });
});
