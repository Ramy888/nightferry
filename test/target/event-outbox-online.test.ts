import { randomUUID } from "node:crypto";
import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import * as contract from "../../target/event-outbox/contract/20261119230001_drop-idempotency-key.ts";
import { migrateTo } from "../../target/event-outbox/migrate.ts";
import * as migration from "../../target/event-outbox/migrations/20261119230000_event-outbox-require-event-id.ts";
import { connectionUrl } from "../../target/event-outbox/online.ts";
import { seed } from "../../target/event-outbox/seed.ts";
import { outboxWriters } from "../../target/event-outbox/writers.ts";
import * as original from "../judge/originals/event-outbox/20261119230000_event-outbox-require-event-id.ts";
import { sleep, waitUntil } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, MIGRATIONS, withClient } from "./support.ts";

const DATABASE = "nf_test_target_online";
const ORIGINAL = "nf_test_target_online_original";
const ROWS = 2500;
const CHECK = "event_outbox_event_id_not_null";

interface Row {
  id: string;
  consumer: string;
  eventId: string | null;
  idempotencyKey?: string | null;
}

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, MIGRATIONS.second);
  await seed(url, ROWS);
  db = knex({ client: "pg", connection: url });
});
afterEach(() => db.destroy());
afterAll(async () => {
  await dropTargetDatabase(DATABASE);
  await dropTargetDatabase(ORIGINAL);
});

const schema = () => withClient(url, readSchema);
const outbox = async () => (await schema()).event_outbox!;
const rows = async (): Promise<Row[]> => db("event_outbox").orderBy("id").select("id", "consumer", "eventId", "idempotencyKey");
const withoutId = async (): Promise<number> => (await db("event_outbox").whereNull("eventId").select("id")).length;

const insert = async (values: Partial<Row>): Promise<Row> =>
  (await db("event_outbox").insert({ consumer: "c", eventType: "t", payload: "{}", ...values }).returning("*"))[0];

const write = async (client: Client, n: number) => {
  for (const { name, sql, params } of outboxWriters) {
    expect((await client.query(sql, params?.(n))).rowCount, name).toBeGreaterThan(0);
  }
};

/** Makes every UPDATE of the row with this id fail, until the returned function is called. */
const refuseUpdateOf = async (id: number) => {
  await db.raw(`
    CREATE FUNCTION refuse_update() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused'; END; $$ LANGUAGE plpgsql;
    CREATE TRIGGER refuse_update BEFORE UPDATE ON event_outbox
    FOR EACH ROW WHEN (NEW.id = ${id}) EXECUTE FUNCTION refuse_update()
  `);
  return () => db.raw("DROP FUNCTION refuse_update() CASCADE");
};

describe("the event id migration on a running app", () => {
  it("delivers everything upstream's migration does and destroys nothing", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, MIGRATIONS.second);
    const other = knex({ client: "pg", connection: originalUrl });
    try {
      await original.up(other);
    } finally {
      await other.destroy();
    }
    const wanted = await withClient(originalUrl, readSchema);

    await migrateTo(url, "latest");

    expect(compareSchemas({ before, original: wanted, rewritten: await schema() })).toEqual({
      missing: [],
      loosened: [],
      destroyed: [],
    });
    expect((await outbox()).constraints).toEqual(before.event_outbox!.constraints);
  });

  it("gives every row an id of its own and leaves the ids and keys that were there", async () => {
    const eventId = randomUUID();
    await insert({ eventId });
    const before = await rows();

    await migration.up(db);

    const after = await rows();
    expect(after.map(({ id, idempotencyKey }) => ({ id, idempotencyKey }))).toEqual(
      before.map(({ id, idempotencyKey }) => ({ id, idempotencyKey })),
    );
    expect(await withoutId()).toBe(0);
    expect(new Set(after.map((row) => row.eventId)).size).toBe(ROWS + 1);
    expect(after.at(-1)!.eventId).toBe(eventId);
  });

  it("lets writes through while it waits for a long transaction, and finishes", async () => {
    await withClient(url, (holder) =>
      withClient(url, async (client) => {
        await holder.query("BEGIN; LOCK TABLE event_outbox IN ROW EXCLUSIVE MODE");
        const settled = Promise.allSettled([migration.up(db)]);
        try {
          await waitUntil("the migration to wait for its lock", async () => {
            const { rowCount } = await client.query(
              `SELECT 1 FROM pg_locks WHERE locktype = 'relation' AND NOT granted
               AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
            );
            return rowCount! > 0;
          });
          await client.query("SET lock_timeout = '1s'");
          // Long enough for the migration to queue for its lock again.
          for (let n = 1; n <= 20; n++) {
            await write(client, n);
            await sleep(50);
          }
        } finally {
          await holder.query("COMMIT");
          await settled;
        }
        expect((await settled)[0]).toMatchObject({ status: "fulfilled" });
      }),
    );

    expect(await withoutId()).toBe(0);
  });

  it("goes on where it stopped when the backfill was interrupted", async () => {
    const allow = await refuseUpdateOf(1500);
    await expect(migration.up(db)).rejects.toThrow("refused");
    expect(await withoutId()).toBe(ROWS - 1000);
    const firstBatch = (await rows()).slice(0, 1000);
    // The default is there already, so a row written in between cannot be missed.
    expect((await insert({})).eventId).not.toBeNull();

    await allow();
    await migration.up(db);

    expect(await withoutId()).toBe(0);
    expect((await rows()).slice(0, 1000)).toEqual(firstBatch);
    expect((await outbox()).columns.eventId).toMatchObject({ nullable: false, default: "gen_random_uuid()" });
  });

  it("finishes a check that an interrupted run left NOT VALID", async () => {
    await db.raw(`ALTER TABLE event_outbox ADD CONSTRAINT ${CHECK} CHECK ("eventId" IS NOT NULL) NOT VALID`);

    await migration.up(db);

    const { columns, constraints } = await outbox();
    expect(columns.eventId!.nullable).toBe(false);
    expect(constraints.every(({ validated }) => validated)).toBe(true);
    expect(constraints.some(({ definition }) => definition.includes("eventId"))).toBe(false);
  });

  it("changes nothing when it runs again after it finished", async () => {
    await migration.up(db);
    const finished = { schema: await schema(), rows: await rows() };

    await migration.up(db);

    expect({ schema: await schema(), rows: await rows() }).toEqual(finished);
  });

  it("goes back to the schema from before, also when it is repeated, and fills new gaps the next time", async () => {
    const before = await outbox();
    await migration.up(db);

    await migration.down(db);
    await migration.down(db);

    const after = await outbox();
    const byDefinition = (a: { definition: string }, b: { definition: string }) =>
      Number(a.definition > b.definition) - Number(a.definition < b.definition);
    expect({ ...after, indexes: after.indexes.toSorted(byDefinition) }).toEqual({
      ...before,
      indexes: before.indexes.toSorted(byDefinition),
    });
    expect((await insert({})).eventId).toBeNull();
    await migration.up(db);
    expect(await withoutId()).toBe(0);
  });

  it("undoes a run that never got to make its progress table", async () => {
    await migration.down(db);

    expect((await outbox()).columns.eventId).toMatchObject({ nullable: true, default: null });
  });
});

describe("the two releases side by side", () => {
  beforeEach(() => migration.up(db));

  it("gives a row written with only an event id the same key", async () => {
    const eventId = randomUUID();
    expect(await insert({ eventId })).toMatchObject({ eventId, idempotencyKey: eventId });
  });

  it("keeps the key of a row written without an event id, and gives it an id", async () => {
    const row = await insert({ idempotencyKey: "chosen" });
    expect(row.idempotencyKey).toBe("chosen");
    expect(row.eventId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("lets a copied key follow the event id on update, and leaves a chosen one", async () => {
    const copied = await insert({ eventId: randomUUID() });
    const chosen = await insert({ idempotencyKey: "chosen" });
    const ids = [randomUUID(), randomUUID()];

    await db("event_outbox").where({ id: copied.id }).update({ eventId: ids[0] });
    await db("event_outbox").where({ id: chosen.id }).update({ eventId: ids[1] });

    expect((await rows()).slice(-2).map((row) => row.idempotencyKey)).toEqual([ids[0], "chosen"]);
  });

  it("skips an event that many sessions insert at the same time", async () => {
    const { sql, params } = outboxWriters[0]!;
    for (let round = 0; round < 10; round++) {
      const values = params!(round);
      const counts = await Promise.all(
        Array.from({ length: 8 }, () => withClient(url, async (client) => (await client.query(sql, values)).rowCount!)),
      );
      expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1);
    }
  });
});

describe("the contract step", () => {
  beforeEach(() => migration.up(db));

  it("drops idempotencyKey and the trigger, and the app goes on", async () => {
    await contract.up(db);
    await contract.up(db);

    const { columns, triggers } = await outbox();
    expect(columns).not.toHaveProperty("idempotencyKey");
    expect(triggers).toHaveLength(1);
    await withClient(url, (client) => write(client, 1));
  });

  it("gives idempotencyKey back, in step for new rows", async () => {
    const { type } = (await outbox()).columns.idempotencyKey!;
    await contract.up(db);

    await contract.down(db);

    expect((await outbox()).columns.idempotencyKey).toMatchObject({ type, nullable: true });
    const eventId = randomUUID();
    expect((await insert({ eventId })).idempotencyKey).toBe(eventId);
  });
});

describe("connectionUrl", () => {
  const read = async (connection: string | Knex.PgConnectionConfig) => {
    const unused = knex({ client: "pg", connection });
    try {
      const address = new URL(connectionUrl(unused));
      return { database: address.pathname, ...Object.fromEntries(address.searchParams) };
    } finally {
      await unused.destroy();
    }
  };

  it("keeps what a connection string says, the session's name and TLS included", async () => {
    expect(await read("postgres://me:p%40ss@db.example:6000/shop?application_name=night&sslmode=no-verify")).toEqual({
      database: "/shop",
      user: "me",
      password: "p@ss",
      host: "db.example",
      port: "6000",
      application_name: "night",
      sslmode: "no-verify",
    });
  });

  it("reads a config object", async () => {
    expect(await read({ host: "db.example", port: 6000, database: "shop", ssl: true })).toEqual({
      database: "/shop",
      host: "db.example",
      port: "6000",
      ssl: "1",
    });
    expect(await read({ host: "db.example", ssl: false })).toEqual({ database: "/", host: "db.example", ssl: "0" });
    expect(await read({ connectionString: "postgres://db.example/shop?user=me" })).toEqual({ database: "/shop", user: "me" });
  });

  it("refuses an ssl object rather than connect without its settings", async () => {
    await expect(read({ host: "db.example", ssl: { ca: "pem" } })).rejects.toThrow("sslmode");
  });
});
