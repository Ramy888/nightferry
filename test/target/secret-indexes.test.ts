import type { Knex } from "knex";
import type { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrateTo } from "../../target/migrate.ts";
import { secretIndexes } from "../../target/secret-indexes/target.ts";
import { waitUntil } from "../rehearsal/support.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, rollBackTo, withClient } from "./support.ts";

const UPDATED = filled(
  ...["type", "secretCommentCiphertext", "secretCommentTag", "secretCommentIV", "secretValueIV", "secretValueTag"],
  ...["secretValueCiphertext", "skipMultilineEncoding", "secretBlindIndex"],
);
const CREATED = {
  ...UPDATED,
  ...filled("version", "userId", "folderId", "secretKeyCiphertext", "secretKeyIV", "secretKeyTag", "algorithm", "keyEncoding"),
};

const queries = (db: Knex) => [
  on(db, "secrets").insert([CREATED]),
  on(db, "secrets").where({ id: 1, folderId: 1 }).update(UPDATED).increment("version", 1),
];

describe("secret-indexes", () => {
  const { prepare, cleanUp, checks } = sliceChecks(secretIndexes, {
    rows: 1000,
    oldQueries: queries,
    newQueries: queries,
    shapes: [
      {
        name: "shared secrets, and personal ones beside the shared secret they replace",
        sql: `SELECT count(*)::int AS secrets, count(DISTINCT s."folderId")::int AS folders, count(s."userId")::int AS with_user,
                     count(shared.id)::int AS beside_shared
              FROM secrets s
              LEFT JOIN secrets shared ON s.type = 'personal' AND shared.type = 'shared'
                AND shared."folderId" = s."folderId" AND shared."secretBlindIndex" = s."secretBlindIndex"`,
        row: { secrets: 1000, folders: 49, with_user: 100, beside_shared: 100 },
      },
    ],
    nonsense: {
      "an index whose build failed": `UPDATE pg_index SET indisvalid = false WHERE indrelid = 'secrets'::regclass AND NOT indisprimary`,
      "secrets in folders that do not exist": `UPDATE secrets SET "folderId" = gen_random_uuid()`,
      "personal secrets without their user": `UPDATE secrets SET "userId" = NULL`,
      "deleted secrets": `DELETE FROM secrets WHERE type = 'personal'`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});

describe("the index on a secret's folder and user", () => {
  const { before, migrations, oldWriters, seed } = secretIndexes;
  const database = `${PREFIX}secret_indexes_online`;
  const VALID = {
    valid: true,
    definition: 'CREATE INDEX secrets_folderid_userid_index ON public.secrets USING btree ("folderId", "userId")',
  };
  let url: string;

  beforeEach(async () => {
    url = await freshDatabase(database);
    await migrateTo(url, migrations, before);
    await seed(url, 1000);
  });
  afterAll(() => dropTargetDatabase(database));

  const migrate = () => migrateTo(url, migrations, "latest");
  const rollBack = () => rollBackTo(url, migrations, before);
  const run = (sql: string) => withClient(url, (client) => client.query(sql));

  const readIndex = async () => {
    const { rows } = await run(
      `SELECT indexrelid AS oid, indisvalid AS valid, pg_get_indexdef(indexrelid) AS definition
       FROM pg_index WHERE indexrelid = to_regclass('secrets_folderid_userid_index')`,
    );
    return rows[0];
  };

  const write = async (client: Client, n: number) => {
    for (const { name, sql, params } of oldWriters) {
      expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
    }
  };

  const writeWithoutWaiting = () =>
    withClient(url, async (client) => {
      await client.query("SET lock_timeout = '1s'");
      await write(client, 2);
    });

  /** Starts `work` beside an open write, which it has to wait for, and calls `meanwhile` while it waits. */
  const besideOpenWrite = (work: () => Promise<void>, statement: string, meanwhile: (working: Promise<void>) => Promise<void>) =>
    withClient(url, async (writer) => {
      await writer.query("BEGIN");
      await write(writer, 1);
      const working = work();
      await waitUntil(`${statement} to wait`, async () => {
        const { rowCount } = await run(
          `SELECT 1 FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND starts_with(query, '${statement}')`,
        );
        return rowCount === 1;
      });
      await meanwhile(working);
      await writer.query("COMMIT");
      await working;
    });

  it("is built while the app keeps writing", async () => {
    await besideOpenWrite(migrate, "CREATE INDEX CONCURRENTLY", writeWithoutWaiting);
    expect(await readIndex()).toMatchObject(VALID);
  });

  it("is dropped while the app keeps writing", async () => {
    await migrate();
    await besideOpenWrite(rollBack, "DROP INDEX CONCURRENTLY", writeWithoutWaiting);
    expect(await readIndex()).toBeUndefined();
  });

  it("is built again after an interrupted build left it invalid", async () => {
    const interrupted = () => expect(migrate()).rejects.toMatchObject({ code: "57014" });
    await besideOpenWrite(interrupted, "CREATE INDEX CONCURRENTLY", async (failing) => {
      await run("SELECT pg_cancel_backend(pid) FROM pg_stat_progress_create_index WHERE datname = current_database()");
      await failing;
    });
    expect(await readIndex()).toMatchObject({ valid: false });

    await migrate();
    expect(await readIndex()).toMatchObject(VALID);
  });

  it("is kept when the migration stopped before it was recorded", async () => {
    await migrate();
    const built = await readIndex();
    await run(`DELETE FROM knex_migrations WHERE name > '${before}.ts'`);

    await migrate();
    expect(built).toMatchObject(VALID);
    expect(await readIndex()).toEqual(built);
  });

  it("may already be gone when the migration is rolled back", async () => {
    await migrate();
    await run("DROP INDEX secrets_folderid_userid_index");
    await rollBack();
    expect(await readIndex()).toBeUndefined();
  });

  it.each(["DROP TABLE secrets", 'ALTER TABLE secrets DROP COLUMN "folderId"', 'ALTER TABLE secrets DROP COLUMN "userId"'])(
    "is left out after %s",
    async (change) => {
      await run(change);
      await migrate();
      expect(await readIndex()).toBeUndefined();
    },
  );
});
