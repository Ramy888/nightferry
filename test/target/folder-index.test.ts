import type { Knex } from "knex";
import type { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { folderIndex } from "../../target/folder-index/target.ts";
import { migrateTo } from "../../target/migrate.ts";
import { waitUntil } from "../rehearsal/support.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, rollBackTo, withClient } from "./support.ts";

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

describe("the folder-index migration while the app writes", () => {
  const database = `${PREFIX}folder_index_online`;
  const { migrations, before, migration, oldWriters } = folderIndex;
  let url: string;

  const migrate = () => migrateTo(url, migrations, "latest");
  const rollBack = () => rollBackTo(url, migrations, before);

  const write = async (client: Client, n: number) => {
    for (const { name, sql, params } of oldWriters) {
      expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
    }
  };

  const indexes = () =>
    withClient(url, async (client) => {
      const { rows } = await client.query<{ oid: string; valid: boolean; definition: string }>(
        `SELECT indexrelid::text AS oid, indisvalid AS valid, pg_get_indexdef(indexrelid) AS definition
         FROM pg_index WHERE indrelid = 'secret_folders'::regclass AND NOT indisprimary`,
      );
      return rows;
    });

  /** Starts `change` while a transaction that wrote a folder is open, and calls `use` once the change waits for it. */
  const whileWaiting = (change: () => Promise<void>, use: (client: Client) => Promise<unknown>) =>
    withClient(url, (writer) =>
      withClient(url, async (other) => {
        await writer.query("BEGIN");
        await write(writer, 1);
        const settled = Promise.allSettled([change()]);
        try {
          await waitUntil("the migration to wait for the open transaction", async () => {
            const { rowCount } = await other.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
            );
            return rowCount === 1;
          });
          await use(other);
        } finally {
          await writer.query("COMMIT");
          await settled;
        }
        return (await settled)[0];
      }),
    );

  const writeWithoutWaiting = async (client: Client) => {
    await client.query("SET lock_timeout = '250ms'");
    await write(client, 2);
  };

  const built = {
    valid: true,
    definition:
      'CREATE INDEX secret_folders_parentid_name_index ON public.secret_folders USING btree ("parentId", name)',
  };

  beforeEach(async () => {
    url = await freshDatabase(database);
    await migrateTo(url, migrations, before);
    await folderIndex.seed(url, 1000);
  });
  afterAll(() => dropTargetDatabase(database));

  it("builds the index upstream's migration builds, and lets writes go on meanwhile", async () => {
    expect(await whileWaiting(migrate, writeWithoutWaiting)).toMatchObject({ status: "fulfilled" });
    expect(await indexes()).toEqual([expect.objectContaining(built)]);
  });

  it("drops the index on the way back, and lets writes go on meanwhile", async () => {
    await migrate();
    expect(await whileWaiting(rollBack, writeWithoutWaiting)).toMatchObject({ status: "fulfilled" });
    expect(await indexes()).toEqual([]);
  });

  it("rebuilds the invalid index an interrupted build leaves behind", async () => {
    const interrupted = await whileWaiting(migrate, (client) =>
      client.query(
        "SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      ),
    );
    expect(interrupted).toMatchObject({ status: "rejected", reason: { code: "57014" } });
    expect(await indexes()).toEqual([expect.objectContaining({ valid: false })]);

    await migrate();
    expect(await indexes()).toEqual([expect.objectContaining(built)]);
  });

  it("keeps the finished index when it stopped before Knex recorded it", async () => {
    await migrate();
    const finished = await indexes();
    await withClient(url, (client) =>
      client.query("DELETE FROM knex_migrations WHERE name = $1", [`${migration}.ts`]),
    );
    await migrate();
    expect(await indexes()).toEqual(finished);
  });

  it("rolls back when the index is already gone", async () => {
    await migrate();
    await withClient(url, (client) => client.query("DROP INDEX secret_folders_parentid_name_index"));
    await rollBack();
    expect(await indexes()).toEqual([]);
  });
});
