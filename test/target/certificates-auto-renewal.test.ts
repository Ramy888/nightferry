import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { down as undrop, up as dropAutoRenewDays } from "../../target/certificates/contract/20251121000000_drop-auto-renew-days.ts";
import { idOf } from "../../target/certificates/ids.ts";
import { migrateTo } from "../../target/certificates/migrate.ts";
import { seed } from "../../target/certificates/seed.ts";
import { certificates as target } from "../../target/certificates/target.ts";
import { nextCertificateWriters } from "../../target/certificates/writers.ts";
import { waitUntil, waitUntilBlocked } from "../rehearsal/support.ts";
import { byCode, CERT_MIGRATIONS, dropTargetDatabase, freshDatabase, rollBackTo, withClient } from "./support.ts";

const DATABASE = "nf_test_cert_auto_renewal";
const DIRECTORY = new URL("../../target/certificates/migrations", import.meta.url).pathname;
const CONFIGS = "pki_api_enrollment_configs";
let url: string;

async function seededBase(): Promise<void> {
  await migrateTo(url, CERT_MIGRATIONS.base);
  await seed(url, 1000);
}

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await seededBase();
});

afterAll(() => dropTargetDatabase(DATABASE));

const rowsOf = <T extends object>(sql: string, values: unknown[] = []): Promise<T[]> =>
  withClient(url, async (c) => (await c.query<T>(sql, values)).rows);

const readConfigs = (daysColumn: string) =>
  rowsOf<{ id: string; days: number | null; updatedAt: Date }>(
    `SELECT id, "autoRenew", "${daysColumn}" AS days, "createdAt", "updatedAt" FROM ${CONFIGS} ORDER BY id`,
  );

const outOfStep = async () => {
  const rows = await rowsOf(`SELECT id FROM ${CONFIGS} WHERE "autoRenewDays" IS DISTINCT FROM "renewBeforeDays"`);
  return rows.length;
};

/** The new indexes and foreign keys, each with whether Postgres trusts it. */
async function renewalObjects(): Promise<Record<string, boolean>> {
  const rows = await rowsOf<{ name: string; valid: boolean }>(
    `SELECT indexrelid::regclass::text AS name, indisvalid AS valid FROM pg_index
     WHERE indrelid = 'certificates'::regclass AND indexrelid::regclass::text LIKE '%\\_renew%'
     UNION ALL
     SELECT conname, convalidated FROM pg_constraint
     WHERE conrelid = 'certificates'::regclass AND conname LIKE '%\\_renew%'`,
  );
  return Object.fromEntries(rows.map(({ name, valid }) => [name, valid]));
}

const ALL_VALID = {
  certificates_renewbeforedays_index: true,
  certificates_renewedbycertificateid_foreign: true,
  certificates_renewedbycertificateid_index: true,
  certificates_renewedfromcertificateid_foreign: true,
  certificates_renewedfromcertificateid_index: true,
};

const forgetMigration = (c: Client) =>
  c.query("DELETE FROM knex_migrations WHERE name = $1", [`${CERT_MIGRATIONS.autoRenewal}.ts`]);

async function withKnex(use: (db: Knex) => Promise<void>): Promise<void> {
  const db = knex({ client: "pg", connection: url });
  try {
    await use(db);
  } finally {
    await db.destroy();
  }
}

describe("the auto-renewal migration", () => {
  it("copies the days of every config without touching anything else, updatedAt included", async () => {
    const before = await readConfigs("autoRenewDays");

    await migrateTo(url, "latest");

    expect(await readConfigs("renewBeforeDays")).toEqual(before);
    expect(await readConfigs("autoRenewDays")).toEqual(before);
    expect(await rowsOf("SELECT viewname FROM pg_views WHERE schemaname = 'public'")).toEqual([]);
  });

  it("uses the names upstream's migration gives its indexes and foreign keys", async () => {
    await migrateTo(url, "latest");

    expect(await renewalObjects()).toEqual(ALL_VALID);
  });

  it.each([
    ["the running release inserts", `INSERT INTO ${CONFIGS} ("autoRenewDays") VALUES (45)`, 45],
    ["the next release inserts", `INSERT INTO ${CONFIGS} ("renewBeforeDays") VALUES (12)`, 12],
    ["an insert names neither column", `INSERT INTO ${CONFIGS} ("autoRenew") VALUES (false)`, null],
    ["the running release updates", `UPDATE ${CONFIGS} SET "autoRenewDays" = 45 WHERE id = '${idOf("config", 2)}'`, 45],
    ["the next release updates", `UPDATE ${CONFIGS} SET "renewBeforeDays" = 12 WHERE id = '${idOf("config", 2)}'`, 12],
    ["the running release clears the days", `UPDATE ${CONFIGS} SET "autoRenewDays" = NULL WHERE id = '${idOf("config", 2)}'`, null],
    ["the next release clears the days", `UPDATE ${CONFIGS} SET "renewBeforeDays" = NULL WHERE id = '${idOf("config", 2)}'`, null],
    ["an update leaves the days alone", `UPDATE ${CONFIGS} SET "autoRenew" = false WHERE id = '${idOf("config", 2)}'`, 14],
  ])("keeps both columns in step when %s", async (_, sql, days) => {
    await migrateTo(url, "latest");

    expect(await rowsOf(`${sql} RETURNING "autoRenewDays", "renewBeforeDays"`)).toEqual([
      { autoRenewDays: days, renewBeforeDays: days },
    ]);
    expect(await outOfStep()).toBe(0);
  });

  it("still stamps updatedAt when a release changes a config", async () => {
    await migrateTo(url, "latest");
    const id = idOf("config", 2);
    const [before] = await rowsOf<{ updatedAt: Date }>(`SELECT "updatedAt" FROM ${CONFIGS} WHERE id = $1`, [id]);

    const [after] = await rowsOf<{ updatedAt: Date }>(
      `UPDATE ${CONFIGS} SET "renewBeforeDays" = 3 WHERE id = $1 RETURNING "updatedAt"`,
      [id],
    );

    expect(after!.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());
  });

  it("finishes what an interrupted run left half done", async () => {
    await withClient(url, async (c) => {
      await c.query(`ALTER TABLE ${CONFIGS} ADD COLUMN "renewBeforeDays" integer`);
      await c.query(`CREATE VIEW pki_api_enrollment_configs_backfill AS
        SELECT 1::bigint AS "key", "autoRenewDays", "renewBeforeDays" FROM ${CONFIGS}`);
      await c.query(`ALTER TABLE certificates ADD COLUMN "renewBeforeDays" integer, ADD COLUMN "renewedFromCertificateId" uuid`);
      await c.query(`ALTER TABLE certificates ADD CONSTRAINT certificates_renewedfromcertificateid_foreign
        FOREIGN KEY ("renewedFromCertificateId") REFERENCES certificates (id) ON DELETE SET NULL NOT VALID`);
      await c.query(`CREATE INDEX certificates_renewbeforedays_index ON certificates ("renewBeforeDays")`);
      await c.query(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'certificates_renewbeforedays_index'::regclass`);
    });

    await migrateTo(url, "latest");

    expect(await renewalObjects()).toEqual(ALL_VALID);
    expect(await outOfStep()).toBe(0);
  });

  it("can run again when only the record of it was lost", async () => {
    await migrateTo(url, "latest");
    const before = await readConfigs("renewBeforeDays");
    await withClient(url, forgetMigration);

    await migrateTo(url, "latest");

    expect(await readConfigs("renewBeforeDays")).toEqual(before);
    expect(await renewalObjects()).toEqual(ALL_VALID);
  });

  it("gives up its place in the lock queue while a transaction is open, and completes afterwards", async () => {
    await withClient(url, async (holder) => {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM certificates LIMIT 1");
      const migration = migrateTo(url, "latest");
      try {
        await waitUntilBlocked(url, 0);
        await waitUntil("the migration to leave the lock queue", async () => {
          const waiting = await rowsOf(
            `SELECT 1 FROM pg_locks WHERE locktype = 'relation' AND NOT granted AND relation = 'certificates'::regclass`,
          );
          return waiting.length === 0;
        });
      } finally {
        await holder.query("COMMIT");
        await migration;
      }
    });

    expect(await renewalObjects()).toEqual(ALL_VALID);
  });

  it("keeps the columns, their data and the trigger when it is rolled back", async () => {
    await migrateTo(url, "latest");
    const id = idOf("config", 2);
    await rowsOf(`UPDATE ${CONFIGS} SET "renewBeforeDays" = 5 WHERE id = $1`, [id]);

    await rollBackTo(url, DIRECTORY, CERT_MIGRATIONS.base);

    expect(await rowsOf(`SELECT "autoRenewDays", "renewBeforeDays" FROM ${CONFIGS} WHERE id = $1`, [id])).toEqual([
      { autoRenewDays: 5, renewBeforeDays: 5 },
    ]);
    await rowsOf(`UPDATE ${CONFIGS} SET "autoRenewDays" = 50 WHERE id = $1`, [id]);
    expect(await outOfStep()).toBe(0);
  });

  it("copies the days again after everything was rolled back and filled anew", async () => {
    await migrateTo(url, "latest");
    await rollBackTo(url, DIRECTORY);
    await seededBase();

    await migrateTo(url, "latest");

    expect(await outOfStep()).toBe(0);
  });

  it("satisfies what the judge asks of the configs", async () => {
    await migrateTo(url, "latest");

    for (const { sql } of target.agree) expect(await rowsOf(sql)).toEqual([{ n: 0 }]);
  });
});

describe("the contract step", () => {
  it("drops autoRenewDays and its trigger, and the next release goes on writing", async () => {
    await migrateTo(url, "latest");
    const before = await readConfigs("renewBeforeDays");

    await withKnex((db) => db.transaction((trx) => dropAutoRenewDays(trx)));

    expect(await readConfigs("renewBeforeDays")).toEqual(before);
    const columns = await rowsOf<{ name: string }>(
      "SELECT column_name AS name FROM information_schema.columns WHERE table_name = $1",
      [CONFIGS],
    );
    expect(columns.map(({ name }) => name).sort(byCode)).toEqual(["autoRenew", "createdAt", "id", "renewBeforeDays", "updatedAt"]);
    for (const { sql, params } of nextCertificateWriters) expect(await rowsOf(sql, params!(1))).toHaveLength(1);
  });

  it("refuses to be undone", async () => {
    await expect(undrop()).rejects.toThrow(/cannot be undone/);
  });
});
