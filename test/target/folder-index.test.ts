import { knex, type Knex } from "knex";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { down, up } from "../../target/folder-index/migrations/20250319134021_recursive-folder-index.ts";
import { folderIndex } from "../../target/folder-index/target.ts";
import { migrateTo } from "../../target/migrate.ts";
import { waitUntil } from "../rehearsal/support.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, withClient } from "./support.ts";

const queries = (db: Knex) => [
  on(db, "secret_folders").insert(filled("name", "envId", "version", "parentId", "description")),
  on(db, "secret_folders")
    .where(filled("envId", "id", "parentId", "isReserved"))
    .update(filled("name", "description"))
    .increment("version", 1),
];

describe("folder-index", () => {
  const { prepare, cleanUp, checks } = sliceChecks(folderIndex, {
    rows: 1000,
    oldQueries: queries,
    newQueries: queries,
    shapes: [
      {
        name: "a tree of folders in every environment",
        sql: `SELECT count(*)::int AS folders, count(DISTINCT f."envId")::int AS environments,
                     count(*) FILTER (WHERE f."parentId" IS NULL)::int AS roots, count(DISTINCT p.id)::int AS parents,
                     count(*) FILTER (WHERE p."envId" <> f."envId")::int AS misplaced
              FROM secret_folders f LEFT JOIN secret_folders p ON p.id = f."parentId"`,
        row: { folders: 1000, environments: 50, roots: 50, parents: 150, misplaced: 0 },
      },
    ],
    nonsense: {
      "an index whose build failed": `UPDATE pg_index SET indisvalid = false WHERE indrelid = 'secret_folders'::regclass AND NOT indisprimary`,
      "folders in a folder that does not exist": `UPDATE secret_folders SET "parentId" = gen_random_uuid() WHERE "parentId" IS NOT NULL`,
      "folders moved to another environment": `UPDATE secret_folders SET "envId" = gen_random_uuid() WHERE "parentId" IS NULL`,
      "deleted folders": `DELETE FROM secret_folders WHERE name = 'service-19'`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});

describe("the folder index while the app writes", () => {
  const database = `${PREFIX}folder_index_busy`;
  const INDEX = {
    valid: true,
    definition: 'CREATE INDEX secret_folders_parentid_name_index ON public.secret_folders USING btree ("parentId", name)',
  };
  const WAITING = `FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%INDEX CONCURRENTLY%'`;
  let url: string;

  beforeEach(async () => {
    url = await freshDatabase(database);
    await migrateTo(url, folderIndex.migrations, folderIndex.before);
    await folderIndex.seed(url, 1000);
  });
  afterAll(() => dropTargetDatabase(database));

  async function withKnex<T>(use: (db: Knex) => Promise<T>): Promise<T> {
    const db = knex({ client: "pg", connection: url, pool: { min: 0, max: 1 } });
    try {
      return await use(db);
    } finally {
      await db.destroy();
    }
  }

  const indexes = () =>
    withClient(url, async (client) => {
      const { rows } = await client.query(
        `SELECT indisvalid AS valid, pg_get_indexdef(indexrelid) AS definition FROM pg_index
         WHERE indrelid = 'secret_folders'::regclass AND NOT indisprimary`,
      );
      return rows;
    });

  /** Runs `meanwhile` while `change` waits for an open transaction; returns what `change` failed with, if it did. */
  const during = (change: (db: Knex) => Promise<void>, meanwhile: () => Promise<void>): Promise<unknown> =>
    withKnex((db) =>
      withClient(url, async (writer) => {
        await writer.query("BEGIN");
        await writer.query("LOCK TABLE secret_folders IN ROW EXCLUSIVE MODE");
        const ended = change(db).then(
          () => undefined,
          (error: unknown) => error,
        );
        await withClient(url, (client) =>
          waitUntil("the migration to wait", async () => (await client.query(`SELECT 1 ${WAITING}`)).rowCount === 1),
        );
        await meanwhile();
        await writer.query("COMMIT");
        return ended;
      }),
    );

  const writeFolders = () =>
    withClient(url, async (client) => {
      await client.query("SET lock_timeout = '250ms'");
      for (const { name, sql, params } of folderIndex.oldWriters) {
        expect((await client.query(sql, params?.(1))).rowCount, name).toBe(1);
      }
    });

  const interrupt = () =>
    withClient(url, async (client) => {
      expect((await client.query(`SELECT pg_terminate_backend(pid) ${WAITING}`)).rowCount).toBe(1);
    });

  it("creates and updates folders while the index is built", async () => {
    expect(await during(up, writeFolders)).toBeUndefined();
    expect(await indexes()).toEqual([INDEX]);
  });

  it("creates and updates folders while the index is dropped", async () => {
    await withKnex(up);
    expect(await during(down, writeFolders)).toBeUndefined();
    expect(await indexes()).toEqual([]);
  });

  it("rebuilds the index after an interrupted build", async () => {
    expect(await during(up, interrupt)).toBeInstanceOf(Error);
    expect(await indexes()).toEqual([{ ...INDEX, valid: false }]);
    await withKnex(up);
    expect(await indexes()).toEqual([INDEX]);
  });

  it("drops the index after an interrupted drop", async () => {
    await withKnex(up);
    expect(await during(down, interrupt)).toBeInstanceOf(Error);
    expect(await indexes()).toEqual([{ ...INDEX, valid: false }]);
    await withKnex(down);
    expect(await indexes()).toEqual([]);
  });

  it.each([
    { name: "build", prepare: async () => {}, change: up, expected: [INDEX] },
    { name: "drop", prepare: up, change: down, expected: [] },
  ])("gives up the $name on a long transaction and can be run again", ({ prepare, change, expected }) =>
    withKnex(async (db) => {
      await prepare(db);
      await withClient(url, async (writer) => {
        await writer.query("BEGIN");
        await writer.query("LOCK TABLE secret_folders IN ROW EXCLUSIVE MODE");
        await expect(change(db)).rejects.toThrow("lock timeout");
        await writer.query("COMMIT");
      });
      expect((await db.raw("SHOW lock_timeout")).rows).toEqual([{ lock_timeout: "0" }]);
      await change(db);
      expect(await indexes()).toEqual(expected);
    }),
  );

  it.each(["parentId", "name"])("does nothing in either direction without the column %s", (column) =>
    withKnex(async (db) => {
      await db.schema.alterTable("secret_folders", (t) => t.renameColumn(column, "other"));
      await up(db);
      await down(db);
      expect(await indexes()).toEqual([]);
    }),
  );

  it("can be repeated in both directions and leaves the connection's lock_timeout as it was", () =>
    withKnex(async (db) => {
      for (const [change, expected] of [[up, [INDEX]], [down, []]] as const) {
        await change(db);
        await change(db);
        expect(await indexes()).toEqual(expected);
      }
      expect((await db.raw("SHOW lock_timeout")).rows).toEqual([{ lock_timeout: "0" }]);
    }));
});
