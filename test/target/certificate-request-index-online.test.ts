import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import * as migration from "../../target/certificate-request-index/migrations/20260608123213_add-certificate-requests-certificate-id-index.ts";
import { certificateRequestIndex } from "../../target/certificate-request-index/target.ts";
import { newWriters, oldWriters } from "../../target/certificate-request-index/writers.ts";
import { migrateTo } from "../../target/migrate.ts";
import { sleep, waitUntil } from "../rehearsal/support.ts";
import { byCode, dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_target_certificate_request_index_online";
const ORIGINAL = "nf_test_target_certificate_request_index_original";
const NAMES = [migration.CERTIFICATE_ID_INDEX, ...migration.PARTIAL_FK_INDEXES].map(({ name }) => name);

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, certificateRequestIndex.migrations, certificateRequestIndex.before);
  await certificateRequestIndex.seed(url, 1000);
  db = knex({ client: "pg", connection: url });
});
afterEach(() => db.destroy());
afterAll(async () => {
  await dropTargetDatabase(DATABASE);
  await dropTargetDatabase(ORIGINAL);
});

const schema = () => withClient(url, readSchema);

/** The migration's indexes that exist, by name, with whether they are valid. */
const added = async (): Promise<Record<string, boolean>> => {
  const { rows } = await db.raw<{ rows: { name: string; valid: boolean }[] }>(
    `SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = ANY(?)`,
    [NAMES],
  );
  return Object.fromEntries(rows.map(({ name, valid }) => [name, valid]).sort(([a], [b]) => byCode(String(a), String(b))));
};
const recorded = async (): Promise<string[]> => {
  const { rows } = await db.raw<{ rows: { index_name: string }[] }>(
    `SELECT index_name FROM ${migration.BOOKKEEPING_TABLE} WHERE migration_id = ?`,
    [migration.MIGRATION_ID],
  );
  return rows.map(({ index_name }) => index_name).sort(byCode);
};
const allValid = Object.fromEntries([...NAMES].sort(byCode).map((name) => [name, true]));

const disagreeing = async (): Promise<number[]> => {
  const counts: number[] = [];
  for (const { sql } of certificateRequestIndex.agree) counts.push((await db.raw(sql)).rows[0].n);
  return counts;
};
const agreeing = certificateRequestIndex.agree.map(() => 0);

const write = async (client: Client, n: number) => {
  for (const { name, sql, params } of oldWriters) {
    expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
  }
};

// An open transaction of the app on both tables, which a CONCURRENTLY build waits for, until `use` has written.
const whileAppTransactionIsOpen = (use: (client: Client) => Promise<unknown>) =>
  withClient(url, (holder) =>
    withClient(url, async (other) => {
      await holder.query("BEGIN; LOCK TABLE certificate_requests, certificates IN ROW EXCLUSIVE MODE");
      const settled = Promise.allSettled([migration.up(db)]);
      try {
        await waitUntil("the migration to wait for the open transaction", async () => {
          const { rowCount } = await other.query(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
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

describe("the index migration on a running app", () => {
  it("builds the same indexes as upstream's migration and destroys nothing", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, "test/judge/originals/certificate-request-index", "latest");
    const original = await withClient(originalUrl, readSchema);

    await migrateTo(url, certificateRequestIndex.migrations, "latest");

    const rewritten = await schema();
    expect(compareSchemas({ before, original, rewritten })).toEqual({ missing: [], loosened: [], destroyed: [] });
    for (const table of ["certificate_requests", "certificates"]) {
      expect(rewritten[table]!.indexes).toEqual(original[table]!.indexes);
    }
  });

  it("lets every write of the running release go on while a build waits for an open transaction", async () => {
    const outcome = await whileAppTransactionIsOpen(async (client) => {
      await client.query("SET lock_timeout = '250ms'");
      for (let n = 1; n <= 20; n++) {
        await write(client, n);
        await sleep(50);
      }
    });

    expect(outcome).toMatchObject({ status: "fulfilled" });
    expect(await added()).toEqual(allValid);
    expect(await disagreeing()).toEqual(agreeing);
  });

  it("rebuilds an index an interrupted run left invalid and keeps the ones it finished", async () => {
    await migration.up(db);
    await db.raw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'certificates_caid_idx'::regclass`);
    await db.raw(`DROP INDEX certificate_requests_applicationid_idx`);

    await migration.up(db);

    expect(await added()).toEqual(allValid);
    expect(await disagreeing()).toEqual(agreeing);
  });

  it("changes nothing when it runs again after it finished", async () => {
    await migration.up(db);
    const finished = await schema();

    await migration.up(db);

    expect(await schema()).toEqual(finished);
  });

  it("refuses an index of the same name with another definition rather than taking it for its own", async () => {
    await db.raw(`CREATE INDEX certificates_caid_idx ON certificates ("caId")`);

    await expect(migration.up(db)).rejects.toThrow(/different definition/);
  });

  it("skips an index whose column is not there, as upstream does", async () => {
    await db.raw(`ALTER TABLE certificate_requests RENAME COLUMN "applicationId" TO "renamedForTest"`);

    await migration.up(db);

    expect(Object.keys(await added())).not.toContain("certificate_requests_applicationid_idx");
    expect(Object.keys(await added())).toHaveLength(NAMES.length - 1);
  });

  it("goes back, also when repeated, and both releases write before and after", async () => {
    await migration.up(db);
    await withClient(url, (client) => write(client, 1));

    await migration.down(db);
    await migration.down(db);

    expect(await added()).toEqual({});
    await withClient(url, (client) => write(client, 2));
    await migration.up(db);
    await withClient(url, async (client) => {
      for (const { name, sql, params } of newWriters) expect((await client.query(sql, params?.(3))).rowCount, name).toBe(1);
    });
    expect(await disagreeing()).toEqual(agreeing);
  });

  it("goes back without dropping an index of the same name that was there before it ran", async () => {
    await db.raw(`CREATE INDEX certificates_caid_idx ON certificates ("caId") WHERE ("caId" IS NOT NULL)`);

    await migration.up(db);
    expect(await recorded()).toEqual(NAMES.filter((name) => name !== "certificates_caid_idx").sort(byCode));
    await migration.down(db);

    expect(await added()).toEqual({ certificates_caid_idx: true });
    expect(await recorded()).toEqual([]);
  });

  it("still owns an index whose build was interrupted before it was recorded again", async () => {
    await migration.up(db);
    await db.raw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'certificates_caid_idx'::regclass`);

    await migration.up(db);
    await migration.down(db);

    expect(await added()).toEqual({});
  });

  it("does nothing when it goes back without having run", async () => {
    await db.raw(`CREATE INDEX certificates_caid_idx ON certificates ("caId") WHERE ("caId" IS NOT NULL)`);

    await migration.down(db);

    expect(await added()).toEqual({ certificates_caid_idx: true });
  });
});

describe("the SQL of a build", () => {
  it("quotes every identifier and keeps a partial index to the rows where its column is set", () => {
    expect(migration.createSql(migration.CERTIFICATE_ID_INDEX)).toBe(
      `CREATE INDEX CONCURRENTLY "certificate_requests_certificate_id_created_at_idx" ON "certificate_requests" ("certificateId", "createdAt")`,
    );
    expect(migration.createSql({ table: 'we"ird', columns: ["caId"], name: "x", partialOn: "caId" })).toBe(
      `CREATE INDEX CONCURRENTLY "x" ON "we""ird" ("caId") WHERE ("caId" IS NOT NULL)`,
    );
  });
});
