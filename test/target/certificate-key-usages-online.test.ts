import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import * as contract from "../../target/certificate-key-usages/contract/20240910070129_drop-pki-key-usage-defaults.ts";
import * as migration from "../../target/certificate-key-usages/migrations/20240910070128_add-pki-key-usages.ts";
import { certificateKeyUsages } from "../../target/certificate-key-usages/target.ts";
import { newWriters, oldWriters } from "../../target/certificate-key-usages/writers.ts";
import { migrateTo } from "../../target/migrate.ts";
import { sleep, waitUntil } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_target_certificate_key_usages_online";
const ORIGINAL = "nf_test_target_certificate_key_usages_original";
const SAME = { missing: [], loosened: [], destroyed: [] };
const DEFAULTS = { keyUsages: ["digitalSignature", "keyEncipherment"], extendedKeyUsages: [] };
const TRIGGERS = ["trg_certificate_templates_pki_key_usage_defaults", "trg_certificates_pki_key_usage_defaults"];
const NONE = [0, 0];

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, certificateKeyUsages.migrations, certificateKeyUsages.before);
  // More certificates than one batch takes.
  await certificateKeyUsages.seed(url, 2500);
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

const sendWith = (writers: WriteStatement[], n: number) => withClient(url, (client) => write(client, writers, n));

/** What the target's agree queries about usages count. */
const disagreeing = async (): Promise<number[]> => {
  const counts: number[] = [];
  for (const { sql } of certificateKeyUsages.agree.slice(0, 2)) counts.push((await db.raw(sql)).rows[0].n);
  return counts;
};

const usagesOf = async (table: string, where: string): Promise<Record<string, unknown>[]> =>
  (await db.raw(`SELECT "keyUsages", "extendedKeyUsages" FROM ${table} WHERE ${where} ORDER BY "id"`)).rows;

const triggerNames = async (): Promise<string[]> =>
  (await db.raw(`SELECT tgname FROM pg_trigger WHERE tgname LIKE 'trg\\_%pki\\_key\\_usage\\_defaults' ORDER BY tgname COLLATE "C"`)).rows.map(
    ({ tgname }: { tgname: string }) => tgname,
  );

const snapshot = async () => [
  (await db.raw(`SELECT "id", "keyUsages", "extendedKeyUsages", "updatedAt" FROM certificate_templates ORDER BY "id"`)).rows,
  (await db.raw(`SELECT "id", "keyUsages", "extendedKeyUsages", "updatedAt" FROM certificates ORDER BY "id"`)).rows,
];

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

describe("the key usages migration on a running app", () => {
  it("delivers everything upstream's migration does, and the contract step takes none of it away", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, "test/judge/originals/certificate-key-usages", "latest");
    const original = await withClient(originalUrl, readSchema);

    await migrateTo(url, certificateKeyUsages.migrations, "latest");
    expect(compareSchemas({ before, original, rewritten: await schema() })).toEqual(SAME);

    await contract.up(db);
    expect(compareSchemas({ before, original, rewritten: await schema() })).toEqual(SAME);
  });

  it("gives every row from before the usages, over several batches, so that every agree query answers 0", async () => {
    await migration.up(db);

    expect(await triggerNames()).toEqual(TRIGGERS);
    expect(await disagreeing()).toEqual(NONE);
    expect(await usagesOf("certificates", `"keyUsages" IS NULL OR "extendedKeyUsages" IS NULL`)).toEqual([]);
  });

  it("finishes the rows that an interrupted run left without usages", async () => {
    await migration.up(db);
    await db.transaction(async (trx) => {
      await trx.raw("SET LOCAL session_replication_role = replica");
      await trx.raw(`UPDATE certificates SET "keyUsages" = NULL, "extendedKeyUsages" = NULL WHERE "commonName" LIKE 'api-1%'`);
      await trx.raw(`UPDATE certificate_templates SET "keyUsages" = NULL, "extendedKeyUsages" = NULL WHERE "name" LIKE 'web-1%'`);
    });
    expect(await disagreeing()).not.toEqual(NONE);

    await migration.up(db);

    expect(await disagreeing()).toEqual(NONE);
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
    expect(await disagreeing()).toEqual(NONE);
    expect(await usagesOf("certificates", `"commonName" LIKE 'issued-%'`)).toEqual(Array(20).fill(DEFAULTS));
  });

  it("changes nothing when it runs again after it finished", async () => {
    await migration.up(db);
    const finished = await snapshot();

    await migration.up(db);

    expect(await snapshot()).toEqual(finished);
  });

  it("goes back without losing a usage, also when repeated, and the running release goes on", async () => {
    await migration.up(db);
    const kept = await snapshot();

    await migration.down(db);
    await migration.down(db);

    expect(await triggerNames()).toEqual([]);
    expect(await snapshot()).toEqual(kept);
    await sendWith(oldWriters, 1);
    expect(await usagesOf("certificates", `"commonName" = 'issued-1.example.com'`)).toEqual([{ keyUsages: null, extendedKeyUsages: null }]);

    await migration.up(db);
    expect(await usagesOf("certificates", `"commonName" = 'issued-1.example.com'`)).toEqual([DEFAULTS]);
  });
});

describe("the two releases side by side", () => {
  beforeEach(() => migration.up(db));

  it("both write, and every agree query answers 0", async () => {
    for (const n of [1, 2, 3]) {
      await sendWith(oldWriters, n);
      await sendWith(newWriters, n);
    }

    expect(await disagreeing()).toEqual(NONE);
  });

  it("gives what the running release writes the usages of the rows from before", async () => {
    await db.transaction(async (trx) => {
      await trx.raw("SET LOCAL session_replication_role = replica");
      await trx.raw(`UPDATE certificate_templates SET "keyUsages" = NULL, "extendedKeyUsages" = NULL`);
    });

    await sendWith(oldWriters, 1);

    expect(await usagesOf("certificate_templates", `"name" IN ('created-1', 'web-2')`)).toEqual([DEFAULTS, DEFAULTS]);
    expect(await usagesOf("certificates", `"commonName" = 'issued-1.example.com'`)).toEqual([DEFAULTS]);
  });

  it("keeps what the next release writes itself, also the extended usages it leaves out", async () => {
    await sendWith(newWriters, 1);

    expect(await usagesOf("certificate_templates", `"name" = 'created-1'`)).toEqual([
      { keyUsages: DEFAULTS.keyUsages, extendedKeyUsages: null },
    ]);
    expect(await usagesOf("certificates", `"commonName" = 'issued-1.example.com'`)).toEqual([
      { keyUsages: DEFAULTS.keyUsages, extendedKeyUsages: ["serverAuth"] },
    ]);
  });
});

describe("the contract step", () => {
  beforeEach(() => migration.up(db));

  it("drops the triggers, and what the running release writes then has no usages, as with upstream's migration", async () => {
    await contract.up(db);
    await contract.up(db);

    expect(await triggerNames()).toEqual([]);
    await sendWith(oldWriters, 1);
    expect(await usagesOf("certificates", `"commonName" = 'issued-1.example.com'`)).toEqual([{ keyUsages: null, extendedKeyUsages: null }]);
    expect(await disagreeing()).toEqual(NONE);
  });

  it("brings the triggers back and fills what was written without them", async () => {
    await contract.up(db);
    await sendWith(oldWriters, 1);

    await contract.down(db);

    expect(await triggerNames()).toEqual(TRIGGERS);
    expect(await usagesOf("certificates", `"commonName" = 'issued-1.example.com'`)).toEqual([DEFAULTS]);
  });
});
