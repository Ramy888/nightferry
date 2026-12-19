import { knex } from "knex";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateTo } from "../../target/event-outbox/migrate.ts";
import { seed } from "../../target/event-outbox/seed.ts";
import { OutboxEntryStore } from "../../target/event-outbox/src/outbox-entry-store.ts";
import { EmittedEvent } from "../../target/event-outbox/src/emitted-event.ts";
import { storeConnection } from "../../target/event-outbox/src/support.ts";
import { OutboxClaim } from "../../target/event-outbox/src/outbox-claim.ts";
import { EventResultStatus } from "../../target/event-outbox/src/outbox-entry.ts";
import { outboxWriters, WRITER_CONSUMER } from "../../target/event-outbox/writers.ts";
import { dropTargetDatabase, freshDatabase, MIGRATIONS, withClient } from "./support.ts";

const DATABASE = "nf_test_target_writers";
let url: string;

beforeAll(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, MIGRATIONS.second);
  await seed(url, 200);
});

afterAll(() => dropTargetDatabase(DATABASE));

const writer = (name: string) => {
  const found = outboxWriters.find((w) => w.name === name);
  if (!found) throw new Error(`no writer ${name}`);
  return found;
};

// Runs each writer once, in the order the app issues them, and returns how many rows each touched.
const runOnce = () =>
  withClient(url, async (c) => {
    const counts: Record<string, number> = {};
    for (let i = 0; i < 12; i++) {
      const insert = writer("insert");
      await c.query(insert.sql, insert.params?.(i + 1));
    }
    const claim = writer("claim");
    const claimed = await c.query(claim.sql, claim.params?.(1));
    counts.claim = claimed.rowCount ?? 0;
    const settle = writer("settle");
    const settled = await c.query(settle.sql, settle.params?.(1));
    counts.settle = settled.rowCount ?? 0;
    const { rows } = await c.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM event_outbox WHERE consumer = $1",
      [WRITER_CONSUMER],
    );
    counts.rows = rows[0]!.n;
    return counts;
  });

describe("outbox writers", () => {
  it("has one statement each for the insert, the claim and the settle", () => {
    expect(outboxWriters.map((w) => w.name)).toEqual(["insert", "claim", "settle"]);
  });

  it("all succeed before the third migration", async () => {
    const counts = await runOnce();

    expect(counts.claim).toBe(10);
    expect(counts.settle).toBe(1);
    expect(counts.rows).toBe(12);
  });

  it("all succeed after the third migration", async () => {
    await migrateTo(url, MIGRATIONS.third);

    const counts = await runOnce();

    expect(counts.claim).toBe(10);
    expect(counts.settle).toBe(1);
    expect(counts.rows).toBe(24);
  });

  it("insert skips an event the consumer already has", async () => {
    await withClient(url, async (c) => {
      const insert = writer("insert");
      const params = insert.params!(1);
      await c.query(insert.sql, params);
      const again = await c.query(insert.sql, params);
      expect(again.rowCount).toBe(0);
    });
  });
});

describe("outbox writers against the store", () => {
  it("send the SQL the store generates", async () => {
    const db = knex({ client: "pg", connection: url });
    const sent: string[] = [];
    db.on("query", (query: { sql: string }) => sent.push(query.sql));
    try {
      const store = new OutboxEntryStore(storeConnection(db));
      const event = EmittedEvent.create({
        id: crypto.randomUUID(),
        type: "writers.resource.happened",
        data: {},
      });
      await store.insert([{ consumer: "sql-check", event }]);
      const claim = await store.claimBatch("sql-check", 10);
      claim.entries[0]!.settle({ status: EventResultStatus.Delivered });
      await store.saveSettled(OutboxClaim.restore({ lockToken: claim.lockToken, entries: claim.entries }));

      const [insertSql, claimSql, settleSql] = sent;
      expect(insertSql).toBe(writer("insert").sql);
      expect(claimSql).toBe(writer("claim").sql);
      expect(settleSql).toContain('update "event_outbox" set "status" = $1, "lastError" = $2, "attempts" = $3, "lockedAt" = $4, "lockToken" = $5 where "id" in');
      expect(writer("settle").sql).toContain(settleSql!.slice(0, settleSql!.indexOf(' where "id" in')));
    } finally {
      await db.destroy();
    }
  });
});
