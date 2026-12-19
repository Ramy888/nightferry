import { randomUUID } from "node:crypto";
import { knex, type Knex } from "knex";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { migrateTo } from "../../target/event-outbox/migrate.ts";
import { OutboxEntryStore } from "../../target/event-outbox/src/outbox-entry-store.ts";
import { TableName } from "../../target/event-outbox/src/schema.ts";
import type { TEventOutbox } from "../../target/event-outbox/src/schema.ts";
import {
  DatabaseError,
  storeConnection,
} from "../../target/event-outbox/src/support.ts";
import {
  describeOutboxEntryStoreContract,
  type TStoredOutboxRow,
} from "./outbox-entry-store-contract.ts";
import { dropTargetDatabase, freshDatabase, MIGRATIONS } from "./support.ts";

const DATABASE = "nf_test_target_store";
let db: Knex;

// The release runs before the last migration and after it.
describe.each([MIGRATIONS.second, "latest"])("with the migrations up to %s", (migration) => {
  beforeAll(async () => {
    const url = await freshDatabase(DATABASE);
    await migrateTo(url, migration);
    db = knex({ client: "pg", connection: url });
  });

  afterAll(async () => {
    await db?.destroy();
    await dropTargetDatabase(DATABASE);
  });

  describeOutboxEntryStoreContract("OutboxEntryStore", async () => {
    await db(TableName.EventOutbox).delete();
    return {
      store: new OutboxEntryStore(storeConnection(db)),
      transaction: (work) =>
        db.transaction((trx) => work(new OutboxEntryStore(storeConnection(trx)))),
      rows: async (consumer) =>
        (
          await db(TableName.EventOutbox)
            .where({ consumer })
            .orderBy("id", "asc")
            .select<TEventOutbox[]>("*")
        ).map((row) => ({ ...row, id: String(row.id) }) as unknown as TStoredOutboxRow),
      // A trigger stamps updatedAt on every update, so backdating needs it off.
      patch: (id, values) =>
        db.transaction(async (trx) => {
          await trx.raw("ALTER TABLE ?? DISABLE TRIGGER USER", [TableName.EventOutbox]);
          await trx(TableName.EventOutbox).where({ id }).update(values);
          await trx.raw("ALTER TABLE ?? ENABLE TRIGGER USER", [TableName.EventOutbox]);
        }),
    };
  });

  describe("OutboxEntryStore.claimBatch", () => {
    // Old pods still insert without an eventId during a rolling deploy.
    test("should give an entry written without an event id one of its own", async () => {
      const store = new OutboxEntryStore(storeConnection(db));
      const consumer = `it-${randomUUID().slice(0, 8)}`;
      const eventId = randomUUID();
      const row = {
        consumer,
        eventType: "it.resource.happened",
        payload: JSON.stringify({}),
        occurredAt: new Date(),
      };
      await db(TableName.EventOutbox).insert([row, row, { ...row, eventId }]);

      const { entries } = await store.claimBatch(consumer, 10);

      expect(entries).toHaveLength(3);
      expect(entries[2]!.eventId).toBe(eventId);
      expect(new Set(entries.map((entry) => entry.eventId)).size).toBe(3);
      entries.forEach((entry) => expect(entry.eventId).toMatch(/^[0-9a-f-]{36}$/));
    });
  });
});

describe("OutboxEntryStore errors", () => {
  test("wraps a failing statement in a DatabaseError naming the operation", async () => {
    const broken = knex({ client: "pg", connection: "postgres://127.0.0.1:1/nf_test_target_none" });
    const store = new OutboxEntryStore(storeConnection(broken));
    try {
      const failures = await Promise.all(
        [
          () => store.findDueConsumers(["a"]),
          () => store.findOldestPendingAgeSeconds(),
          () => store.claimBatch("a", 1),
          () => store.lockStaleClaims({ thresholdMs: 1, limit: 1 }),
          () => store.deleteTerminalOlderThan({ deliveredBefore: new Date(), failedBefore: new Date(), batchSize: 1 }),
        ].map((call) => call().catch((error: unknown) => error)),
      );

      for (const error of failures) {
        expect(error).toBeInstanceOf(DatabaseError);
      }
      expect(failures.map((error) => (error as DatabaseError).operation)).toEqual([
        "EventOutbox: findDueConsumers",
        "EventOutbox: findOldestPendingAgeSeconds",
        "EventOutbox: claimBatch",
        "EventOutbox: lockStaleClaims",
        "EventOutbox: deleteTerminalOlderThan",
      ]);
    } finally {
      await broken.destroy();
    }
  });
});
