import { randomUUID } from "node:crypto";
import { knex, type Knex } from "knex";
import { Client } from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { relfilenodes } from "../../src/rehearsal/locks.ts";
import { down as undoContract, up as contract } from "../../target/certificate-order-id/contract/20260824173421_drop-certificate-order-backfill.ts";
import { alterCertificates, urlOf } from "../../target/certificate-order-id/online.ts";
import { certificateOrderId as target } from "../../target/certificate-order-id/target.ts";
import { migrateTo } from "../../target/migrate.ts";
import { idOf } from "../../target/seeding.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, rollBackTo, withClient } from "./support.ts";

const DATABASE = `${PREFIX}certificate_order_id_online`;
const ROWS = 2000;
const certificate = (n: number): string => idOf("certificate", n);
let url: string;

const migrate = (name = "latest"): Promise<void> => migrateTo(url, target.migrations, name);
const query = <T extends object>(sql: string, params: unknown[] = []): Promise<T[]> =>
  withClient(url, async (client) => (await client.query<T>(sql, params)).rows);

async function withKnex<T>(use: (db: Knex) => Promise<T>): Promise<T> {
  const db = knex({ client: "pg", connection: url });
  try {
    return await use(db);
  } finally {
    await db.destroy();
  }
}

async function orders(): Promise<Map<string, string | null>> {
  const rows = await query<{ id: string; orderId: string | null }>('SELECT id, "orderId" FROM certificates');
  return new Map(rows.map(({ id, orderId }) => [id, orderId]));
}

async function expectAgreement(): Promise<void> {
  for (const { name, sql } of target.agree) expect(await query(sql), name).toEqual([{ n: 0 }]);
}

/** Issues a certificate as the running release does, which names no order. */
async function issue(renewedFrom: string | null = null): Promise<string> {
  const id = randomUUID();
  await query(
    `INSERT INTO certificates (id, status, "serialNumber", "friendlyName", "commonName", "notBefore", "notAfter", "projectId",
                               "renewedFromCertificateId")
     SELECT $1::uuid, 'active', $1::text, 'new', 'new', now(), now(), min(id), $2::uuid FROM projects`,
    [id, renewedFrom],
  );
  return id;
}

/** Makes every update of one certificate fail, so that the backfill stops halfway. */
async function obstruct(id: string): Promise<void> {
  await query(`CREATE FUNCTION obstruct() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'obstructed'; END $$`);
  await query(`CREATE TRIGGER obstruct BEFORE UPDATE ON certificates FOR EACH ROW WHEN (OLD.id = '${id}') EXECUTE FUNCTION obstruct()`);
}

const clearWay = () => query("DROP FUNCTION obstruct() CASCADE");

/** Runs `use` while another session has an open transaction that wrote to the table. */
async function duringWrite<T>(use: (writer: Client) => Promise<T>): Promise<T> {
  return withClient(url, async (writer) => {
    await writer.query("BEGIN");
    await writer.query("UPDATE certificates SET status = status WHERE id = $1", [certificate(7)]);
    return use(writer);
  });
}

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrate(target.before);
  await target.seed(url, ROWS);
});

afterAll(() => dropTargetDatabase(DATABASE));

describe("the online migration of certificate-order-id", () => {
  it("delivers a required column with a default, without rewriting the table or leaving its check behind", async () => {
    const filenode = () => withClient(url, async (client) => (await relfilenodes(client)).certificates);
    const before = await filenode();
    await migrate();
    expect(await filenode()).toBe(before);
    expect(
      await query("SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'certificates' AND column_name = 'orderId'"),
    ).toEqual([{ data_type: "uuid", is_nullable: "NO", column_default: "gen_random_uuid()" }]);
    expect(await query("SELECT conname FROM pg_constraint WHERE conrelid = 'certificates'::regclass AND contype = 'c'")).toEqual([]);
    await expectAgreement();
  });

  it("updates one row of every page before it comes back to a page for the next", async () => {
    await query("CREATE TABLE places AS SELECT id, (ctid::text::point)[0] AS page FROM certificates");
    await migrate();
    expect(
      await query(
        `SELECT count(DISTINCT page)::int AS pages
         FROM certificate_order_backfill_1 JOIN places ON places.id = "certificateId"
         WHERE n <= 100`,
      ),
    ).toEqual([{ pages: 100 }]);
  });

  it("gives a renewal the order of its chain when it was made before the chain had one", async () => {
    await migrate(target.migration);
    const renewal = await issue(certificate(7));
    const next = await issue(renewal);
    expect((await orders()).get(certificate(7))).toBeNull();
    await migrate();
    await expectAgreement();
    const found = await orders();
    expect(found.get(renewal)).toBe(found.get(certificate(7)));
    expect(found.get(next)).toBe(found.get(certificate(7)));
  });

  it("gives certificates that renew each other in a circle an order each", async () => {
    for (const [from, to] of [[7, 8], [8, 7]] as const) {
      await query('UPDATE certificates SET "renewedFromCertificateId" = $1 WHERE id = $2', [certificate(from), certificate(to)]);
    }
    await migrate();
    const found = await orders();
    expect([...found.values()]).not.toContain(null);
    expect(found.get(certificate(7))).not.toBe(found.get(certificate(8)));
  });

  it("keeps the renewals of the running release in step afterwards", async () => {
    await migrate();
    const first = await issue(certificate(7));
    const second = await issue(certificate(7));
    const linked = await issue();
    const told = await issue();
    const order = randomUUID();
    await query('UPDATE certificates SET "renewedFromCertificateId" = $1 WHERE id = $2', [certificate(8), linked]);
    await query('UPDATE certificates SET "renewedFromCertificateId" = $1, "orderId" = $2 WHERE id = $3', [certificate(9), order, told]);
    const found = await orders();
    expect(found.get(first)).toBe(found.get(certificate(7)));
    expect(found.get(second)).not.toBe(found.get(certificate(7)));
    expect(found.get(linked)).toBe(found.get(certificate(8)));
    expect(found.get(told)).toBe(order);
  });

  it("goes on after an interruption, and keeps the orders it gave and those the app wrote meanwhile", async () => {
    await migrate(target.migration);
    await obstruct(certificate(7));
    await expect(migrate()).rejects.toThrow("obstructed");
    await clearWay();
    const halfway = await orders();
    const order = randomUUID();
    await query('UPDATE certificates SET "orderId" = $1 WHERE id = $2', [order, certificate(7)]);
    await migrate();
    await expectAgreement();
    const found = await orders();
    expect(found.get(certificate(7))).toBe(order);
    for (const [id, given] of halfway) if (given !== null) expect(found.get(id)).toBe(given);
  });

  it("changes nothing when all of it runs again", async () => {
    await migrate();
    const before = await orders();
    await query("DELETE FROM knex_migrations WHERE name > $1", [`${target.before}.ts`]);
    await migrate();
    expect(await orders()).toEqual(before);
  });

  it("fills the column again after a rollback", async () => {
    await migrate();
    await rollBackTo(url, target.migrations, target.before);
    expect(await query("SELECT 1 FROM information_schema.columns WHERE column_name = 'orderId'")).toEqual([]);
    await migrate();
    await expectAgreement();
  });

  it("lets writes through while it waits for an open transaction", async () => {
    await duringWrite(async (writer) => {
      let over = false;
      const migration = migrate(target.migration).finally(() => {
        over = true;
      });
      for (let n = 0; n < 30; n++) {
        await withClient(url, async (client) => {
          await client.query("SET statement_timeout = '1s'");
          await client.query("UPDATE certificates SET status = status WHERE id = $1", [certificate(8)]);
        });
      }
      expect(over).toBe(false);
      await writer.query("COMMIT");
      await migration;
    });
    expect(await query(`SELECT 1 AS found FROM information_schema.columns WHERE table_name = 'certificates' AND column_name = 'orderId'`)).toHaveLength(1);
  });

  it("gives up on a lock that never comes, and reports other errors at once", async () => {
    await withKnex(async (db) => {
      await duringWrite(() => expect(alterCertificates(db, [], { attempts: 2, pauseMs: 1 })).rejects.toMatchObject({ code: "55P03" }));
      await expect(alterCertificates(db, ["SELECT nonsense"])).rejects.toMatchObject({ code: "42703" });
    });
  });

  it("connects the backfill as Knex is connected", () => {
    const parsed = (given: string): Record<string, unknown> => {
      const { connectionParameters } = new Client({ connectionString: given }) as unknown as { connectionParameters: Record<string, unknown> };
      const { host, port, user, password, database, application_name, ssl } = connectionParameters;
      return { host, port, user, password, database, application_name, ssl };
    };
    const guarded = new URL("postgres://someone@db.example.com:6543/some_db?application_name=night");
    guarded.password = `@/ ${randomUUID()}`;
    for (const given of [
      guarded.toString(),
      "postgres://someone@db.example.com/some_db?ssl=true",
      "postgres://someone@db.example.com/some_db?sslmode=verify-full",
      "postgres://someone@localhost/some_db?host=/tmp",
    ]) {
      const db = knex({ client: "pg", connection: given });
      expect(parsed(urlOf(db.client.config.connection))).toEqual(parsed(given));
    }
  });

  it("refuses a connection that a URL cannot describe", () => {
    expect(() => urlOf({ host: "unused" })).toThrow(TypeError);
    expect(() => urlOf({ database: "unused", ssl: { ca: "unused" } })).toThrow(TypeError);
  });

  it("has a contract step that takes away the trigger and the queues, and can bring the trigger back", async () => {
    const leftovers = () =>
      query<{ name: string }>(
        `SELECT tgname AS name FROM pg_trigger WHERE tgname = 'certs_orderid_keep_in_step'
         UNION ALL SELECT relname FROM pg_class WHERE relkind = 'r' AND relname LIKE 'certificate_order_backfill%'
         UNION ALL SELECT proname FROM pg_proc WHERE proname IN ('certs_orderid_keep_in_step', 'apply_certificate_orders')`,
      );
    await migrate();
    expect(await leftovers()).toHaveLength(5);
    await withKnex(contract);
    expect(await leftovers()).toEqual([]);
    await expectAgreement();
    await withKnex(undoContract);
    expect(await leftovers()).toHaveLength(2);
  });
});
