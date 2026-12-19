import { randomUUID } from "node:crypto";
import { knex, type Knex } from "knex";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connect } from "../../src/rehearsal/db.ts";
import * as contract from "../../target/event-outbox/contract/20261219000000_event-outbox-drop-idempotency-key.ts";
import { migrateTo } from "../../target/event-outbox/migrate.ts";
import { down, up } from "../../target/event-outbox/migrations/20261119230000_event-outbox-require-event-id.ts";
import { changeTable, connectionUrl } from "../../target/event-outbox/online-ddl.ts";
import { seed } from "../../target/event-outbox/seed.ts";
import { sleep } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, MIGRATIONS, withClient } from "./support.ts";

const DATABASE = "nf_test_target_require_event_id";
const ROWS = 1200;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

interface Ids {
  id: string;
  eventId: string | null;
  idempotencyKey: string | null;
}

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, MIGRATIONS.second);
  db = knex({ client: "pg", connection: url });
});

afterEach(async () => {
  await db.destroy();
  await dropTargetDatabase(DATABASE);
});

const outbox = () => db<Ids>("event_outbox");

/** Inserts as a pod does: the new release names `eventId`, one from before it `idempotencyKey`. */
async function insert(values: Partial<Ids>, conflict?: "eventId" | "idempotencyKey"): Promise<Ids | undefined> {
  const columns = Object.keys(values).map((name) => `, "${name}"`).join("");
  const bound = Object.keys(values).map((_, i) => `, $${i + 1}`).join("");
  const target = {
    eventId: 'ON CONFLICT ("consumer", "eventId") DO NOTHING',
    idempotencyKey: 'ON CONFLICT ("consumer", "idempotencyKey") WHERE "idempotencyKey" IS NOT NULL DO NOTHING',
  };
  const { rows } = await withClient(url, (client) =>
    client.query<Ids>(
      `INSERT INTO event_outbox ("consumer", "eventType", "payload"${columns}) VALUES ('c', 't', '{}'${bound})
       ${conflict === undefined ? "" : target[conflict]} RETURNING *`,
      Object.values(values),
    ),
  );
  return rows[0];
}

async function update(id: string, values: Partial<Ids>): Promise<Ids> {
  const [row] = await outbox().where({ id }).update(values).returning("*");
  return row as Ids;
}

async function countWhere(condition: string): Promise<number> {
  const { rows } = await db.raw<{ rows: { n: number }[] }>(`SELECT count(*)::int AS n FROM event_outbox WHERE ${condition}`);
  return rows[0]!.n;
}

const isNullable = async (): Promise<boolean> =>
  (await db("event_outbox").columnInfo("eventId") as unknown as { nullable: boolean }).nullable;

const checks = async (): Promise<string[]> => {
  const { rows } = await db.raw<{ rows: { conname: string }[] }>(
    "SELECT conname FROM pg_constraint WHERE conrelid = 'event_outbox'::regclass AND conname LIKE '%event_id%'",
  );
  return rows.map(({ conname }) => conname);
};

describe("rows from before the migration", () => {
  it("get an event id of their own and keep their key", async () => {
    await seed(url, ROWS);
    await up(db);

    expect(await countWhere(`"idempotencyKey" = 'seed-' || "id"`)).toBe(ROWS);
    const { rows } = await db.raw<{ rows: { n: number }[] }>('SELECT count(DISTINCT "eventId")::int AS n FROM event_outbox');
    expect(rows[0]!.n).toBe(ROWS);
    expect(await isNullable()).toBe(false);
    expect(await checks()).toEqual([]);
  });

  it("have the missing value copied from the other one when it can be", async () => {
    const [key, eventId] = [randomUUID(), randomUUID()];
    const keyed = await insert({ idempotencyKey: key });
    const identified = await insert({ eventId });
    const bare = await insert({});
    await up(db);

    expect(await outbox().where({ id: keyed!.id }).first()).toMatchObject({ eventId: key, idempotencyKey: key });
    expect(await outbox().where({ id: identified!.id }).first()).toMatchObject({ eventId, idempotencyKey: eventId });
    const filled = await outbox().where({ id: bare!.id }).first();
    expect(filled!.eventId).toMatch(UUID);
    expect(filled!.idempotencyKey).toBe(filled!.eventId);
  });

  it("that hold one event twice, once per release, do not stop it", async () => {
    const event = randomUUID();
    const keyed = await insert({ idempotencyKey: event });
    const identified = await insert({ eventId: event });
    await up(db);

    const first = await outbox().where({ id: keyed!.id }).first();
    expect(first!.idempotencyKey).toBe(event);
    expect(first!.eventId).toMatch(UUID);
    expect(first!.eventId).not.toBe(event);
    expect(await outbox().where({ id: identified!.id }).first()).toMatchObject({ eventId: event, idempotencyKey: null });
  });
});

describe("while both releases run", () => {
  beforeEach(() => up(db));

  it("an insert of either release fills both columns", async () => {
    const [eventId, key] = [randomUUID(), randomUUID()];
    expect(await insert({ eventId }, "eventId")).toMatchObject({ eventId, idempotencyKey: eventId });
    expect(await insert({ idempotencyKey: key }, "idempotencyKey")).toMatchObject({ eventId: key, idempotencyKey: key });
    const text = await insert({ idempotencyKey: "order-1" }, "idempotencyKey");
    expect(text!.idempotencyKey).toBe("order-1");
    expect(text!.eventId).toMatch(UUID);
    const none = await insert({ eventId: null });
    expect(none!.eventId).toMatch(UUID);
    expect(none!.idempotencyKey).toBe(none!.eventId);
  });

  it.each([
    ["eventId", "idempotencyKey"],
    ["idempotencyKey", "eventId"],
    ["eventId", "eventId"],
    ["idempotencyKey", "idempotencyKey"],
  ] as const)("an event inserted by %s is skipped when it comes again by %s", async (first, second) => {
    const event = randomUUID();
    expect(await insert({ [first]: event }, first)).toBeDefined();
    expect(await insert({ [second]: event }, second)).toBeUndefined();
    expect(await countWhere("true")).toBe(1);
  });

  it("a change of one column reaches the other", async () => {
    const row = await insert({ eventId: randomUUID() });
    const [eventId, key] = [randomUUID(), randomUUID()];
    expect(await update(row!.id, { eventId })).toMatchObject({ eventId, idempotencyKey: eventId });
    expect(await update(row!.id, { idempotencyKey: key })).toMatchObject({ eventId: key, idempotencyKey: key });
    expect(await update(row!.id, { idempotencyKey: null })).toMatchObject({ eventId: key, idempotencyKey: key });
  });

  it("a key that is not a UUID is never overwritten, nor does it change the event id", async () => {
    const row = await insert({ idempotencyKey: "order-1" });
    const eventId = randomUUID();
    expect(await update(row!.id, { eventId })).toMatchObject({ eventId, idempotencyKey: "order-1" });
    expect(await update(row!.id, { idempotencyKey: "order-2" })).toMatchObject({ eventId, idempotencyKey: "order-2" });
  });
});

describe("an interrupted migration", () => {
  it("goes on where the backfill stopped", async () => {
    await seed(url, ROWS);
    await db.raw(`CREATE FUNCTION fail_late() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN IF NEW.id = 700 THEN RAISE EXCEPTION 'interrupted'; END IF; RETURN NEW; END $$`);
    await db.raw("CREATE TRIGGER fail_late BEFORE UPDATE ON event_outbox FOR EACH ROW EXECUTE FUNCTION fail_late()");
    await expect(up(db)).rejects.toThrow("interrupted");
    expect(await countWhere('"eventId" IS NOT NULL')).toBe(500);
    const before = await outbox().where({ id: "1" }).first();

    await db.raw("DROP TRIGGER fail_late ON event_outbox");
    await up(db);

    expect(await countWhere('"eventId" IS NULL')).toBe(0);
    expect(await outbox().where({ id: "1" }).first()).toEqual(before);
    expect(await isNullable()).toBe(false);
  });

  it("finishes when the check was left behind, and can be repeated once done", async () => {
    await up(db);
    await db.raw(`ALTER TABLE event_outbox ALTER COLUMN "eventId" DROP NOT NULL,
      ADD CONSTRAINT event_outbox_event_id_not_null CHECK ("eventId" IS NOT NULL) NOT VALID`);
    await up(db);
    await up(db);

    expect(await isNullable()).toBe(false);
    expect(await checks()).toEqual([]);
  });
});

describe("rolling back", () => {
  it("keeps the data and the index the app needs, and the next run fills new gaps", async () => {
    await seed(url, 10);
    await up(db);
    const before = await outbox().orderBy("id");
    await down(db);
    await down(db);

    expect(await outbox().orderBy("id")).toEqual(before);
    expect(await isNullable()).toBe(true);
    const eventId = randomUUID();
    await insert({ eventId }, "eventId");
    expect(await insert({ eventId }, "eventId")).toBeUndefined();
    expect(await insert({ idempotencyKey: "after" }, "idempotencyKey")).toMatchObject({ eventId: null });

    await up(db);
    expect(await countWhere('"eventId" IS NULL')).toBe(0);
  });
});

describe("changeTable", () => {
  const addNote = ["ALTER TABLE event_outbox ADD COLUMN note text"];

  it("tries again until a long transaction is over", async () => {
    const client = await connect(url);
    await client.query("BEGIN");
    await client.query("LOCK TABLE event_outbox IN ROW EXCLUSIVE MODE");
    const change = changeTable(db, "event_outbox", addNote, { pauseMs: 10 });
    // Longer than one attempt waits for its lock.
    await sleep(400);
    await client.query("COMMIT");
    await client.end();
    await change;

    expect(await db.schema.hasColumn("event_outbox", "note")).toBe(true);
  });

  it("gives up after the last attempt, and at once on any other error", async () => {
    const client = await connect(url);
    await client.query("BEGIN");
    await client.query("LOCK TABLE event_outbox IN ROW EXCLUSIVE MODE");
    const change = changeTable(db, "event_outbox", addNote, { attempts: 2, pauseMs: 1 });
    await expect(change).rejects.toMatchObject({ code: "55P03" });
    await client.end();

    await expect(changeTable(db, "event_outbox", ["SELECT nothing"])).rejects.toMatchObject({ code: "42703" });
  });
});

describe("connectionUrl", () => {
  it("leads to the same database with the same settings", async () => {
    const address = new URL("postgres://db.example:6000/a%20b?application_name=x");
    const generated = `${randomUUID()}/?@`;
    address.username = "some@one";
    address.password = generated;
    const other = knex({ client: "pg", connection: address.toString() });
    const same = knex({ client: "pg", connection: connectionUrl(other) });
    try {
      const settings = same.client.connectionSettings;
      expect(settings).toMatchObject({
        host: "db.example", port: "6000", user: "some@one", database: "a b", application_name: "x",
      });
      expect(settings.password).toBe(generated);
    } finally {
      await Promise.all([other.destroy(), same.destroy()]);
    }
  });
});

describe("the contract step", () => {
  it("drops the old column and the triggers, and the new release still writes", async () => {
    await up(db);
    await contract.up(db);
    await contract.up(db);

    expect(await db.schema.hasColumn("event_outbox", "idempotencyKey")).toBe(false);
    const eventId = randomUUID();
    expect(await insert({ eventId }, "eventId")).toMatchObject({ eventId });
    expect(await insert({ eventId }, "eventId")).toBeUndefined();
  });

  it("refuses to pretend that it can be undone", async () => {
    await expect(contract.down()).rejects.toThrow(/backup/);
  });
});
