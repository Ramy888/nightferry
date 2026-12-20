import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import * as migration from "../../target/certificate-order-id/migrations/20260824173418_add-certificate-order-id.ts";
import { certificateOrderId } from "../../target/certificate-order-id/target.ts";
import { migrateTo } from "../../target/migrate.ts";
import { idOf } from "../../target/seeding.ts";
import { waitUntil } from "../rehearsal/support.ts";
import { on } from "./slice-contract.ts";
import { dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_target_order_online";
const ORIGINAL = "nf_test_target_order_online_original";
// More than two batches.
const ROWS = 2500;

const { agree, before: BASE, migrations, newWriters, oldWriters, seed } = certificateOrderId;
const certificate = (n: number) => idOf("certificate", n);

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, migrations, BASE);
  await seed(url, ROWS);
  db = knex({ client: "pg", connection: url });
});
afterEach(() => db.destroy());
afterAll(async () => {
  await dropTargetDatabase(DATABASE);
  await dropTargetDatabase(ORIGINAL);
});

const schema = () => withClient(url, readSchema);

const orders = async (): Promise<Record<string, string | null>> => {
  const { rows } = await db.raw<{ rows: { id: string; orderId: string | null }[] }>(`SELECT "id", "orderId" FROM certificates`);
  return Object.fromEntries(rows.map(({ id, orderId }) => [id, orderId]));
};

const orderOf = async (id: string) => (await orders())[id];

const expectAgreement = async () => {
  for (const { name, sql } of agree) expect((await db.raw(sql)).rows, name).toEqual([{ n: 0 }]);
};

/** Issues a certificate as the running release does, renewed from `original`, and returns its id. */
const renew = async (client: Client, original: string): Promise<string> => {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO certificates ("status", "friendlyName", "commonName", "serialNumber", "notBefore", "notAfter", "projectId",
                               "renewedFromCertificateId")
     SELECT 'active', 'renewal', 'renewal', gen_random_uuid()::text, now(), now(), "projectId", "id"
     FROM certificates WHERE "id" = $1 RETURNING "id"`,
    [original],
  );
  return rows[0]!.id;
};

const untilWaitingFor = (client: Client, lock: string) =>
  waitUntil(`the migration to wait for a ${lock} lock`, async () => {
    const { rowCount } = await client.query(
      `SELECT 1 FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = $1`,
      [lock],
    );
    return rowCount! > 0;
  });

const APP = "app";

/** Stops the migration in its first batch for as long as another session holds the advisory lock. Spares the app. */
const stopInFirstBatch = () =>
  db.raw(`
    CREATE FUNCTION stop_batch() RETURNS trigger AS $$
    BEGIN
      IF current_setting('application_name') <> '${APP}' THEN PERFORM pg_advisory_xact_lock_shared(1); END IF;
      RETURN NEW;
    END; $$ LANGUAGE plpgsql;
    CREATE TRIGGER stop_batch BEFORE UPDATE ON certificates FOR EACH ROW EXECUTE FUNCTION stop_batch()
  `);

/** Runs `up` against a transaction that begins with `hold`, and commits it once `use` is over. `up` must succeed. */
const migrateAgainst = (hold: string, use: (other: Client, holder: Client) => Promise<unknown>) =>
  withClient(url, (holder) =>
    withClient(url, async (other) => {
      await holder.query("BEGIN");
      await holder.query(hold);
      const settled = Promise.allSettled([migration.up(db)]);
      try {
        await use(other, holder);
      } finally {
        await holder.query("COMMIT");
        await settled;
      }
      expect((await settled)[0]).toMatchObject({ status: "fulfilled" });
    }),
  );

const write = async (client: Client, writers: typeof oldWriters, n: number) => {
  for (const { name, sql, params } of writers) {
    expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
  }
};

describe("the order migration on a running app", () => {
  it("delivers everything upstream's migration does and destroys nothing", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, "test/judge/originals/certificate-order-id", "latest");
    const original = await withClient(originalUrl, readSchema);

    await migrateTo(url, migrations, "latest");

    const rewritten = await schema();
    expect(compareSchemas({ before, original, rewritten })).toEqual({ missing: [], loosened: [], destroyed: [] });
    expect(rewritten.certificates!.constraints.filter(({ kind }) => kind === "check")).toEqual([]);
  });

  it("gives chains that span batches one order each", async () => {
    await migration.up(db);

    await expectAgreement();
    const found = await orders();
    expect(found[certificate(3)]).toBe(found[certificate(1)]);
    expect(found[certificate(6)]).not.toBe(found[certificate(4)]);
  });

  it("gives certificates renewed from each other in a circle an order", async () => {
    const [one, two] = [certificate(7), certificate(8)];
    await db("certificates").where({ id: one }).update({ renewedFromCertificateId: two });
    await db("certificates").where({ id: two }).update({ renewedFromCertificateId: one });

    await migration.up(db);

    expect(Object.values(await orders())).not.toContain(null);
  });

  it("lets writes through while it waits for a long transaction on certificates", async () => {
    // Only the running release writes here: the column the next release writes does not exist yet.
    await migrateAgainst("LOCK TABLE certificates IN ROW EXCLUSIVE MODE", async (client) => {
      await untilWaitingFor(client, "relation");
      await client.query("SET lock_timeout = '1s'");
      for (let n = 1; n <= 20; n++) await write(client, oldWriters, n);
    });

    await expectAgreement();
  });

  it("lets both releases write while a batch is in flight", async () => {
    await migration.up(db);
    await db.raw(`ALTER TABLE certificates ALTER COLUMN "orderId" DROP NOT NULL`);
    // The certificates the writers touch keep their orders, so the batch holds none of them.
    await db.raw(`UPDATE certificates SET "orderId" = NULL WHERE "id" = ANY (?::uuid[])`, [[1, 2, 3, 4, 5, 6].map(certificate)]);
    await stopInFirstBatch();

    await migrateAgainst("SELECT pg_advisory_lock(1)", async (client, holder) => {
      await untilWaitingFor(client, "advisory");
      await client.query(`SET application_name = '${APP}'`);
      await client.query("SET lock_timeout = '1s'");
      for (let n = 1; n <= 20; n++) {
        await write(client, oldWriters, n);
        await write(client, newWriters, n);
      }
      await holder.query("SELECT pg_advisory_unlock(1)");
    });

    expect(Object.values(await orders())).not.toContain(null);
    await expectAgreement();
  });

  it("changes most certificates in place, so that the table hardly grows", async () => {
    const pages = async () => (await db.raw(`SELECT pg_relation_size('certificates')::int / 8192 AS n`)).rows[0].n as number;
    const before = await pages();

    await migration.up(db);

    // Moving every certificate would double it.
    expect(await pages()).toBeLessThan(before * 1.4);
  });

  it("finds the certificates an update moves to the end of the table while it walks", async () => {
    await stopInFirstBatch();

    await migrateAgainst("SELECT pg_advisory_lock(1)", async (client, holder) => {
      await untilWaitingFor(client, "advisory");
      const last = Array.from({ length: 1000 }, (_, index) => certificate(ROWS - index));
      await holder.query(`UPDATE certificates SET "status" = "status" WHERE "id" = ANY ($1::uuid[])`, [last]);
      await holder.query("COMMIT");
      await holder.query("SELECT pg_advisory_unlock(1)");
    });

    expect(Object.values(await orders())).not.toContain(null);
    await expectAgreement();
  });

  it("takes over the order of a renewal that is linked while its original is filled", async () => {
    await stopInFirstBatch();
    let renewal = "";

    await migrateAgainst("SELECT pg_advisory_lock(1)", async (client, holder) => {
      await untilWaitingFor(client, "advisory");
      renewal = await renew(holder, certificate(7));
      await holder.query("SELECT pg_advisory_unlock(1)");
      await untilWaitingFor(client, "transactionid");
    });

    expect(await orderOf(renewal)).toBe(await orderOf(certificate(7)));
    await expectAgreement();
  });

  it("finishes what an interrupted run left, and keeps the orders it gave", async () => {
    await migration.up(db);
    const given = await orders();
    await db.raw(`ALTER TABLE certificates ALTER COLUMN "orderId" DROP NOT NULL`);
    await db.raw(`UPDATE certificates SET "orderId" = NULL WHERE "id" = ANY (?::uuid[])`, [[2, 7].map(certificate)]);
    await db.raw(`ALTER TABLE certificates ADD CONSTRAINT certificates_order_id_not_null CHECK ("orderId" IS NOT NULL) NOT VALID`);

    await migration.up(db);

    expect(await orders()).toEqual({ ...given, [certificate(7)]: expect.any(String) });
    const { columns, constraints } = (await schema()).certificates!;
    expect(columns.orderId).toMatchObject({ nullable: false });
    expect(constraints.filter(({ kind }) => kind === "check")).toEqual([]);
    await expectAgreement();
  });

  it("changes nothing when it runs again after it finished", async () => {
    await migration.up(db);
    const finished = { schema: await schema(), orders: await orders() };

    await migration.up(db);

    expect({ schema: await schema(), orders: await orders() }).toEqual(finished);
  });

  it("goes back to an optional column without a trigger, keeps the orders, and can run again", async () => {
    const before = (await schema()).certificates!;
    await migration.down(db);
    await migration.up(db);
    const given = await orders();

    await migration.down(db);
    await migration.down(db);

    const { columns, ...rest } = (await schema()).certificates!;
    expect({ columns, ...rest }).toEqual({
      ...before,
      columns: { ...before.columns, orderId: expect.objectContaining({ nullable: true, default: null }) },
    });
    expect(await orders()).toEqual(given);
    await withClient(url, (client) => write(client, oldWriters, 1));
    await migration.up(db);
    expect(await orders()).toMatchObject(given);
    await expectAgreement();
  });
});

describe("the two releases side by side", () => {
  beforeEach(() => migration.up(db));

  it("both write, and every order holds", async () => {
    await withClient(url, async (client) => {
      for (const n of [1, 2, 3]) {
        await write(client, oldWriters, n);
        await write(client, newWriters, n);
      }
    });

    await expectAgreement();
  });

  it("lets only the first renewal join the order of its original", async () => {
    const [first, second] = await withClient(url, async (client) => [
      await renew(client, certificate(7)),
      await renew(client, certificate(7)),
    ]);

    const found = await orders();
    expect(found[first!]).toBe(found[certificate(7)]);
    expect(found[second!]).not.toBe(found[certificate(7)]);
    await expectAgreement();
  });

  it("lets only one of two renewals that are issued at once join the order of its original", async () => {
    const [first, second] = await withClient(url, (one) =>
      withClient(url, async (two) => {
        await one.query("BEGIN");
        const early = await renew(one, certificate(7));
        const late = renew(two, certificate(7));
        await untilWaitingFor(one, "transactionid");
        await one.query("COMMIT");
        return [early, await late];
      }),
    );

    const found = await orders();
    expect(found[first]).toBe(found[certificate(7)]);
    expect(found[second]).not.toBe(found[certificate(7)]);
    await expectAgreement();
  });

  it("lets a certificate join the order when it is linked later, and leaves it alone afterwards", async () => {
    const linked = { renewedFromCertificateId: certificate(7) };
    const row = () => on(db, "certificates").where({ id: certificate(8) });
    await row().update(linked);
    expect(await orderOf(certificate(8))).toBe(await orderOf(certificate(7)));

    const orderId = idOf("order", 1);
    await row().update({ ...linked, orderId });

    expect(await orderOf(certificate(8))).toBe(orderId);
  });
});
