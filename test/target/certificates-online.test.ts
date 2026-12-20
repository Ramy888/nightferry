import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import * as contract from "../../target/certificates/contract/20251021112357_drop-auto-renew-days.ts";
import { migrateTo } from "../../target/certificates/migrate.ts";
import * as migration from "../../target/certificates/migrations/20251021112356_add-certificate-auto-renewal.ts";
import { briefly } from "../../target/certificates/online.ts";
import { seed } from "../../target/certificates/seed.ts";
import { certificateWriters, nextCertificateWriters } from "../../target/certificates/writers.ts";
import { migrateTo as migrateIn } from "../../target/migrate.ts";
import { sleep, waitUntil } from "../rehearsal/support.ts";
import { CERT_MIGRATIONS, dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_cert_online";
const ORIGINAL = "nf_test_cert_online_original";
const CONFIGS = "pki_api_enrollment_configs";
const LONG_AGO = "2020-01-01T00:00:00.000Z";

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, CERT_MIGRATIONS.base);
  await seed(url, 1000);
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

const days = async (): Promise<Record<string, unknown>[]> =>
  (await db.raw(`SELECT * FROM ${CONFIGS} ORDER BY id`)).rows;

const differing = async (): Promise<number> =>
  (await db.raw(`SELECT 1 FROM ${CONFIGS} WHERE "autoRenewDays" IS DISTINCT FROM "renewBeforeDays"`)).rows.length;

/** Runs `up` while another transaction holds what `hold` takes, and calls `use` once `up` waits for a lock of that kind. */
const whileWaiting = (lock: string, hold: string, use: (client: Client) => Promise<unknown>) =>
  withClient(url, (holder) =>
    withClient(url, async (other) => {
      await holder.query(hold);
      const settled = Promise.allSettled([migration.up(db)]);
      try {
        await waitUntil(`the migration to wait for a ${lock} lock`, async () => {
          const { rowCount } = await other.query(
            `SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = $1`,
            [lock],
          );
          return rowCount === 1;
        });
        await use(other);
      } finally {
        await holder.query("COMMIT");
        await settled;
      }
      return (await settled)[0];
    }),
  );

const WRITING_TRANSACTION = "BEGIN; LOCK TABLE certificates IN ROW EXCLUSIVE MODE";
// An index build waits at its end for every older snapshot.
const READING_TRANSACTION = "BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT 1";

describe("the auto-renewal migration on a running app", () => {
  it("delivers everything upstream's migration does and destroys nothing", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateIn(originalUrl, "test/judge/originals/certificates", "latest");
    const original = await withClient(originalUrl, readSchema);

    await migrateTo(url, "latest");

    expect(compareSchemas({ before, original, rewritten: await schema() })).toEqual({
      missing: [],
      loosened: [],
      destroyed: [],
    });
  });

  it("copies the days of every config, over several batches, without touching updatedAt", async () => {
    await db.raw(
      `INSERT INTO ${CONFIGS} ("autoRenewDays", "updatedAt") SELECT g % 365 + 1, ? FROM generate_series(1, 2500) AS g`,
      [LONG_AGO],
    );
    const before = await days();

    await migration.up(db);

    expect(await days()).toEqual(before.map((row) => ({ ...row, renewBeforeDays: row.autoRenewDays })));
  });

  it("lets writes through while it waits for a long transaction on certificates", async () => {
    const outcome = await whileWaiting("relation", WRITING_TRANSACTION, async (client) => {
      await client.query("SET lock_timeout = '1s'");
      // Long enough for the migration to queue for its lock again.
      for (let n = 1; n <= 20; n++) {
        await write(client, certificateWriters, n);
        await sleep(50);
      }
    });

    expect(outcome).toMatchObject({ status: "fulfilled" });
    expect(await differing()).toBe(0);
  });

  it("lets writes through while it builds an index", async () => {
    const outcome = await whileWaiting("virtualxid", READING_TRANSACTION, async (client) => {
      await client.query("SET lock_timeout = '1s'");
      await write(client, certificateWriters, 1);
    });

    expect(outcome).toMatchObject({ status: "fulfilled" });
  });

  it("finishes when it runs again after an index build was cancelled", async () => {
    const outcome = await whileWaiting("virtualxid", READING_TRANSACTION, (client) =>
      client.query(
        `SELECT pg_cancel_backend(pid) FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event = 'virtualxid'`,
      ),
    );
    expect(outcome).toMatchObject({ status: "rejected", reason: { code: "57014" } });
    expect((await schema()).certificates!.indexes.filter(({ valid }) => !valid)).toHaveLength(1);

    await migration.up(db);

    const { indexes, constraints } = (await schema()).certificates!;
    expect(indexes.filter(({ valid }) => !valid)).toEqual([]);
    expect(indexes.filter(({ definition }) => definition.includes("renew"))).toHaveLength(3);
    const keys = constraints.filter(({ definition }) => definition.includes("renewed"));
    expect(keys.map(({ validated }) => validated)).toEqual([true, true]);
  });

  it("validates a foreign key that an interrupted run left NOT VALID", async () => {
    const validated = async () =>
      (await schema())
        .certificates!.constraints.filter(({ definition }) => definition.includes("renewed"))
        .map((constraint) => constraint.validated);
    await migration.up(db);
    const key = "certificates_renewedfromcertificateid_foreign";
    await db.raw(`ALTER TABLE certificates DROP CONSTRAINT ${key}`);
    await db.raw(
      `ALTER TABLE certificates ADD CONSTRAINT ${key} FOREIGN KEY ("renewedFromCertificateId")
       REFERENCES certificates (id) ON DELETE SET NULL NOT VALID`,
    );
    expect(await validated()).toContain(false);

    await migration.up(db);

    expect(await validated()).toEqual([true, true]);
  });

  it("gives every connection back, so a pool of one is enough", async () => {
    const single = knex({
      client: "pg",
      connection: url,
      pool: { min: 0, max: 1 },
      acquireConnectionTimeout: 2000,
    });
    try {
      await migration.up(single);
      await migration.down(single);
    } finally {
      await single.destroy();
    }
  });

  it("changes nothing when it runs again after it finished", async () => {
    await migration.up(db);
    const finished = { schema: await schema(), days: await days() };

    await migration.up(db);

    expect({ schema: await schema(), days: await days() }).toEqual(finished);
  });

  it("goes back to the schema and the days from before, also when it is repeated", async () => {
    const before = { schema: await schema(), days: await days() };
    await migration.up(db);

    await migration.down(db);
    await migration.down(db);

    expect({ schema: await schema(), days: await days() }).toEqual(before);
  });
});

describe("the two releases side by side", () => {
  beforeEach(() => migration.up(db));

  const created = async (values: Record<string, unknown>) =>
    (await db.table(CONFIGS).insert(values).returning("*"))[0] as Record<string, unknown> & { id: string };
  const updated = async (id: string, values: Record<string, unknown>) =>
    (await db.table(CONFIGS).where({ id }).update(values).returning("*"))[0] as Record<string, unknown>;

  it("both write, and the two columns agree", async () => {
    await withClient(url, async (client) => {
      for (const n of [1, 2, 3]) {
        await write(client, certificateWriters, n);
        await write(client, nextCertificateWriters, n);
      }
    });

    expect(await differing()).toBe(0);
  });

  for (const [mine, other] of [
    ["autoRenewDays", "renewBeforeDays"],
    ["renewBeforeDays", "autoRenewDays"],
  ] as const) {
    it(`carries what is written to ${mine} over to ${other}`, async () => {
      const { id, ...row } = await created({ [mine]: 14 });
      expect(row).toMatchObject({ [mine]: 14, [other]: 14 });
      expect(await updated(id, { [mine]: 21 })).toMatchObject({ [mine]: 21, [other]: 21 });
      expect(await updated(id, { autoRenew: true })).toMatchObject({ [mine]: 21, [other]: 21 });
      expect(await updated(id, { [mine]: null })).toMatchObject({ [mine]: null, [other]: null });
    });
  }

  it("still stamps updatedAt when the app updates a config", async () => {
    const { id } = await created({ renewBeforeDays: 14, updatedAt: LONG_AGO });

    const { updatedAt } = await updated(id, { renewBeforeDays: 15 });

    expect((updatedAt as Date).getTime()).toBeGreaterThan(new Date(LONG_AGO).getTime());
  });
});

describe("the contract step", () => {
  beforeEach(() => migration.up(db));

  it("drops autoRenewDays and the trigger, and the next release goes on", async () => {
    await contract.up(db);
    await contract.up(db);

    const { columns, triggers } = (await schema())[CONFIGS]!;
    expect(columns).not.toHaveProperty("autoRenewDays");
    expect(triggers).toHaveLength(1);
    await withClient(url, (client) => write(client, nextCertificateWriters, 1));
  });

  it("gives autoRenewDays back with its days, and the running release goes on", async () => {
    const before = await days();
    await contract.up(db);

    await contract.down(db);

    expect(await days()).toEqual(before);
    await withClient(url, (client) => write(client, certificateWriters, 1));
    expect(await differing()).toBe(0);
  });

  it("does not give autoRenewDays back at all when its days cannot be copied", async () => {
    await contract.up(db);
    const before = { schema: await schema(), days: await days() };
    await db.raw(`
      CREATE FUNCTION refuse_update() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused'; END; $$ LANGUAGE plpgsql;
      CREATE TRIGGER refuse_update BEFORE UPDATE ON ${CONFIGS} FOR EACH ROW EXECUTE FUNCTION refuse_update()
    `);

    await expect(contract.down(db)).rejects.toThrow("refused");

    await db.raw("DROP FUNCTION refuse_update() CASCADE");
    expect({ schema: await schema(), days: await days() }).toEqual(before);
  });
});

describe("briefly", () => {
  it("gives up after its last attempt at a lock", async () => {
    let attempts = 0;
    await withClient(url, async (holder) => {
      await holder.query(WRITING_TRANSACTION);
      const locking = briefly(
        db,
        (trx) => {
          attempts++;
          return trx.raw("LOCK TABLE certificates IN ACCESS EXCLUSIVE MODE");
        },
        { attempts: 2, pauseMs: 1 },
      );
      await expect(locking).rejects.toMatchObject({ code: "55P03" });
    });

    expect(attempts).toBe(2);
  });

  it("does not repeat work that failed for another reason", async () => {
    let attempts = 0;
    const failing = briefly(db, (trx) => {
      attempts++;
      return trx.raw("SELECT 1 FROM missing_table");
    });

    await expect(failing).rejects.toMatchObject({ code: "42P01" });
    expect(attempts).toBe(1);
  });
});
