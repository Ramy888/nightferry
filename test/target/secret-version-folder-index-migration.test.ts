import type { Client } from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { migrateTo } from "../../target/migrate.ts";
import { secretVersionFolderIndex as target } from "../../target/secret-version-folder-index/target.ts";
import { idOf } from "../../target/seeding.ts";
import { waitUntil } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, rollBackTo, withClient } from "./support.ts";

const DATABASE = `${PREFIX}secret_folder_index_build`;
const INDEX = "secret_versions_v2_folderid_index";
const BUILT = [
  { valid: true, definition: `CREATE INDEX ${INDEX} ON public.secret_versions_v2 USING btree ("folderId")` },
];
let url: string;

const migrate = () => migrateTo(url, target.migrations, target.migration);

const indexes = () =>
  withClient(url, async (client) => {
    const { rows } = await client.query(
      `SELECT indisvalid AS valid, pg_get_indexdef(indexrelid) AS definition
       FROM pg_index WHERE indexrelid = to_regclass($1)`,
      [INDEX],
    );
    return rows;
  });

/** Write `n` is about secret `n + 1`, which the seed puts in folder `n + 2` as long as there are folders left. */
const folderOfWrite = (n: number): string => idOf("folder", n + 2);

async function writeAll(client: Client, n: number): Promise<void> {
  for (const { name, sql, params } of target.oldWriters) {
    const { rowCount, rows } = await client.query<{ folderId: string | null }>(sql, params?.(n));
    expect(rowCount, name).toBe(1);
    expect(rows[0]?.folderId, `the folder ${name} stored`).toBe(folderOfWrite(n));
  }
}

/** Starts the migration behind an open write, which holds the build up, and runs `use` while it waits. */
const duringBuild = (use: (migration: Promise<void>) => Promise<void>) =>
  withClient(url, async (writer) => {
    await writer.query("BEGIN");
    await writeAll(writer, 1);
    const migration = migrate();
    try {
      await withClient(url, (client) =>
        waitUntil("the index build to start", async () => {
          const { rowCount } = await client.query(
            "SELECT 1 FROM pg_stat_progress_create_index WHERE datname = current_database()",
          );
          return rowCount === 1;
        }),
      );
      await use(migration);
    } finally {
      await writer.query("COMMIT");
      await Promise.allSettled([migration]);
    }
  });

const interruptBuild = () =>
  duringBuild(async (migration) => {
    const interrupted = expect(migration).rejects.toMatchObject({ code: "57014" });
    await withClient(url, (client) =>
      client.query("SELECT pg_cancel_backend(pid) FROM pg_stat_progress_create_index WHERE datname = current_database()"),
    );
    await interrupted;
  });

describe("the index on the folder of a secret version", () => {
  beforeEach(async () => {
    url = await freshDatabase(DATABASE);
    await migrateTo(url, target.migrations, target.before);
    await target.seed(url, 100);
  });
  afterAll(() => dropTargetDatabase(DATABASE));

  it("is the one upstream's migration makes, and is gone after a rollback", async () => {
    await migrate();
    expect(await indexes()).toEqual(BUILT);
    await rollBackTo(url, target.migrations, target.before);
    expect(await indexes()).toEqual([]);
  });

  it("lets the app write while it is built", async () => {
    await duringBuild(async (migration) => {
      await withClient(url, async (client) => {
        await client.query("SET lock_timeout = '1s'");
        await writeAll(client, 2);
      });
      expect(await indexes()).toMatchObject([{ valid: false }]);
      expect(await Promise.race([migration, Promise.resolve("building")])).toBe("building");
    });
    expect(await indexes()).toEqual(BUILT);
  });

  it("is rebuilt when the migration runs again after an interrupted build", async () => {
    await interruptBuild();
    expect(await indexes()).toMatchObject([{ valid: false }]);
    await migrate();
    expect(await indexes()).toEqual(BUILT);
  });

  it("is kept when the migration was interrupted before it was recorded", async () => {
    await migrate();
    await withClient(url, (client) =>
      client.query("DELETE FROM knex_migrations WHERE name = $1", [`${target.migration}.ts`]),
    );
    await migrate();
    expect(await indexes()).toEqual(BUILT);
  });

  it("is left out, both ways, when the versions have no folder", async () => {
    await withClient(url, (client) => client.query('ALTER TABLE secret_versions_v2 DROP COLUMN "folderId"'));
    await migrate();
    expect(await indexes()).toEqual([]);
    await rollBackTo(url, target.migrations, target.before);
    expect(await indexes()).toEqual([]);
  });
});
