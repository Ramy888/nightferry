import { fileURLToPath } from "node:url";
import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareSchemas, readSchema, type Schema } from "../../src/judge/schema.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { metadataCertificate } from "../../target/metadata-certificate/target.ts";
import { migrateTo } from "../../target/migrate.ts";
import { waitUntil } from "../rehearsal/support.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, rollBackTo, withClient } from "./support.ts";

const insertEntry = (db: Knex, ...owner: string[]) => on(db, "resource_metadata").insert([filled("key", "value", "orgId", ...owner)]);

const oldQueries = (db: Knex) => [
  insertEntry(db, "secretId"),
  on(db, "certificates")
    .where((b) => void b.where({ id: 1 }))
    .update(filled("status", "revokedAt", "revocationReason")),
];

describe("metadata-certificate", () => {
  const { prepare, cleanUp, checks } = sliceChecks(metadataCertificate, {
    rows: 1000,
    oldQueries,
    newQueries: (db) => [
      ...oldQueries(db),
      insertEntry(db, "certificateId"),
      insertEntry(db, "certificateRequestId", "certificateRequestCreatedAt"),
    ],
    shapes: [
      {
        name: "metadata on secrets, identities, users and dynamic secrets, some of it encrypted",
        sql: `SELECT count(*)::int AS entries, count("secretId")::int AS on_secrets, count("identityId")::int AS on_identities,
                     count("userId")::int AS on_users, count("dynamicSecretId")::int AS on_dynamic_secrets,
                     count("encryptedValue")::int AS encrypted
              FROM resource_metadata`,
        row: { entries: 1000, on_secrets: 700, on_identities: 100, on_users: 100, on_dynamic_secrets: 100, encrypted: 50 },
      },
    ],
    nonsense: {
      "an index whose build failed": `UPDATE pg_index SET indisvalid = false WHERE indrelid = 'resource_metadata'::regclass AND NOT indisprimary`,
      "metadata of secrets given to a certificate": `UPDATE resource_metadata SET "certificateId" = (SELECT id FROM certificates LIMIT 1)`,
      "metadata of certificates that do not exist": `UPDATE resource_metadata SET "certificateId" = gen_random_uuid() WHERE "certificateId" IS NOT NULL`,
      "requests named with another time": `UPDATE resource_metadata SET "certificateRequestCreatedAt" = now() WHERE "certificateRequestId" IS NOT NULL`,
      "deleted metadata": `DELETE FROM resource_metadata WHERE "userId" IS NOT NULL`,
      "deleted certificates": `DELETE FROM certificates WHERE status = 'active'`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});

const REWRITE = `${PREFIX}metadata_certificate_rewrite`;
const ORIGINAL = `${PREFIX}metadata_certificate_original`;
const ORIGINALS = fileURLToPath(new URL("../judge/originals/metadata-certificate", import.meta.url));
const { migrations, before, seed, oldWriters, newWriters } = metadataCertificate;

const REQUEST_KEY = "resource_metadata_certificaterequestid_certificaterequestcreate";

/** What the migration has done after each of its statements, up to the first index. */
const STEPS = [
  `ALTER TABLE resource_metadata ADD COLUMN "certificateId" uuid`,
  `ALTER TABLE resource_metadata ADD CONSTRAINT resource_metadata_certificateid_foreign
   FOREIGN KEY ("certificateId") REFERENCES certificates (id) ON DELETE CASCADE NOT VALID`,
  "ALTER TABLE resource_metadata VALIDATE CONSTRAINT resource_metadata_certificateid_foreign",
  `ALTER TABLE resource_metadata ADD COLUMN "certificateRequestId" uuid, ADD COLUMN "certificateRequestCreatedAt" timestamptz`,
  `ALTER TABLE resource_metadata ADD CONSTRAINT ${REQUEST_KEY}
   FOREIGN KEY ("certificateRequestId", "certificateRequestCreatedAt") REFERENCES certificate_requests (id, "createdAt")
   ON DELETE CASCADE NOT VALID`,
  `ALTER TABLE resource_metadata VALIDATE CONSTRAINT ${REQUEST_KEY}`,
  `CREATE INDEX idx_resource_metadata_certificate_id ON resource_metadata ("certificateId")`,
];

const FAILED_BUILD = "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'idx_resource_metadata_certificate_id'::regclass";

async function send(client: Client, writers: WriteStatement[]): Promise<void> {
  for (const { sql, params } of writers) await client.query(sql, params?.(1));
}

const schemaOf = (url: string): Promise<Schema> => withClient(url, readSchema);

async function foreignKeysOf(url: string): Promise<string[]> {
  const { rows } = await withClient(url, (client) =>
    client.query<{ name: string }>(
      `SELECT conname AS name FROM pg_constraint
       WHERE conrelid = 'resource_metadata'::regclass AND contype = 'f' ORDER BY conname COLLATE "C"`,
    ),
  );
  return rows.map(({ name }) => name);
}

describe("the rewrite of metadata-certificate", () => {
  let original: Schema;
  let originalForeignKeys: string[];

  /** A seeded base on which `statements` have run. */
  async function baseWith(statements: string[] = []): Promise<{ url: string; base: Schema }> {
    const url = await freshDatabase(REWRITE);
    await migrateTo(url, migrations, before);
    await seed(url, 1000);
    const base = await schemaOf(url);
    await withClient(url, async (client) => {
      for (const sql of statements) await client.query(sql);
    });
    return { url, base };
  }

  async function expectDelivered(url: string, base: Schema): Promise<void> {
    const rewritten = await schemaOf(url);
    expect(compareSchemas({ before: base, original, rewritten })).toEqual({ missing: [], loosened: [], destroyed: [] });
    expect(rewritten.resource_metadata!.indexes).toHaveLength(original.resource_metadata!.indexes.length);
    expect(rewritten.resource_metadata!.constraints).toHaveLength(original.resource_metadata!.constraints.length);
  }

  beforeAll(async () => {
    const url = await freshDatabase(ORIGINAL);
    await migrateTo(url, ORIGINALS, "latest");
    original = await schemaOf(url);
    originalForeignKeys = await foreignKeysOf(url);
  });

  afterAll(async () => {
    await dropTargetDatabase(REWRITE);
    await dropTargetDatabase(ORIGINAL);
  });

  it.each([
    ...Array.from({ length: STEPS.length + 1 }, (_, done) => ({ name: `${done} statements`, statements: STEPS.slice(0, done) })),
    { name: "an index build that failed", statements: [...STEPS, FAILED_BUILD] },
  ])("delivers the original's schema when it runs again after $name", async ({ statements }) => {
    const { url, base } = await baseWith(statements);
    await migrateTo(url, migrations, "latest");
    await expectDelivered(url, base);
  });

  it("lets both releases write while it builds an index", async () => {
    const { url, base } = await baseWith(STEPS.slice(0, -1));
    await withClient(url, async (open) => {
      await open.query("BEGIN");
      await send(open, oldWriters.slice(0, 1));
      const writeDuringBuild = () =>
        withClient(url, async (client) => {
          await waitUntil("the index build to wait for the open write", async () => {
            const { rowCount } = await client.query("SELECT 1 FROM pg_stat_progress_create_index WHERE datname = current_database()");
            return rowCount === 1;
          });
          await client.query("SET lock_timeout = '250ms'");
          await send(client, newWriters);
          await open.query("COMMIT");
        });
      await Promise.all([migrateTo(url, migrations, "latest"), writeDuringBuild()]);
    });
    await expectDelivered(url, base);
  });

  it("gives up on a lock it does not get, leaves no timeout on the connection, and can run again", async () => {
    const { url, base } = await baseWith();
    const db = knex({ client: "pg", connection: url, pool: { min: 1, max: 1 } });
    const timeouts = async () =>
      (await db.raw("SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement")).rows;
    try {
      const untouched = await timeouts();
      await withClient(url, async (reader) => {
        await reader.query("BEGIN");
        await reader.query("LOCK TABLE resource_metadata IN ACCESS SHARE MODE");
        await expect(db.migrate.latest({ directory: migrations })).rejects.toMatchObject({ code: "55P03" });
        await reader.query("COMMIT");
      });
      expect(await timeouts()).toEqual(untouched);
      await db.migrate.latest({ directory: migrations });
      expect(await timeouts()).toEqual(untouched);
    } finally {
      await db.destroy();
    }
    await expectDelivered(url, base);
  });

  it("names the foreign keys as the original does, and drops them with their columns", async () => {
    const { url } = await baseWith();
    const baseForeignKeys = await foreignKeysOf(url);
    await migrateTo(url, migrations, "latest");
    const delivered = await foreignKeysOf(url);
    expect(delivered).toEqual(originalForeignKeys);
    expect(delivered).toEqual(expect.arrayContaining(["resource_metadata_certificateid_foreign", REQUEST_KEY]));
    await rollBackTo(url, migrations, before);
    expect(await foreignKeysOf(url)).toEqual(baseForeignKeys);
  });

  it.each([
    { name: "whole", statements: [] },
    {
      name: "after an interrupted rollback",
      statements: [
        "DROP INDEX idx_resource_metadata_certificate_request_id",
        `ALTER TABLE resource_metadata DROP COLUMN "certificateRequestCreatedAt", DROP COLUMN "certificateRequestId"`,
      ],
    },
  ])("rolls back to the base, $name, and keeps every row", async ({ statements }) => {
    const { url, base } = await baseWith();
    await migrateTo(url, migrations, "latest");
    await withClient(url, async (client) => {
      await send(client, newWriters);
      for (const sql of statements) await client.query(sql);
    });
    await rollBackTo(url, migrations, before);
    expect(await schemaOf(url)).toEqual(base);
    const { rows } = await withClient(url, (client) => client.query("SELECT count(*)::int AS n FROM resource_metadata"));
    expect(rows).toEqual([{ n: 1003 }]);
  });
});
