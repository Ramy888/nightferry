import { knex } from "knex";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateTo } from "../../target/event-outbox/migrate.ts";
import { byCode, dropTargetDatabase, freshDatabase, MIGRATIONS, withClient } from "./support.ts";

const DATABASE = "nf_test_target_migrations";
let url: string;

beforeAll(async () => {
  url = await freshDatabase(DATABASE);
});

afterAll(() => dropTargetDatabase(DATABASE));

interface Column {
  column_name: string;
  is_nullable: string;
  column_default: string | null;
}

const columns = (): Promise<Record<string, Column>> =>
  withClient(url, async (c) => {
    const { rows } = await c.query<Column>(
      `SELECT column_name, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'event_outbox'`,
    );
    return Object.fromEntries(rows.map((row) => [row.column_name, row]));
  });

const indexes = (): Promise<Record<string, string>> =>
  withClient(url, async (c) => {
    const { rows } = await c.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'event_outbox'",
    );
    return Object.fromEntries(rows.map((row) => [row.indexname, row.indexdef]));
  });

const BASE_COLUMNS = [
  "attempts",
  "consumer",
  "createdAt",
  "eventType",
  "id",
  "lastError",
  "lockToken",
  "lockedAt",
  "nextRetryAt",
  "occurredAt",
  "payload",
  "status",
  "updatedAt",
];

const NOT_NULL = [
  "attempts",
  "consumer",
  "createdAt",
  "eventType",
  "id",
  "nextRetryAt",
  "occurredAt",
  "payload",
  "status",
  "updatedAt",
];

const BASE_INDEXES = [
  "event_outbox_drain_idx",
  "event_outbox_pkey",
  "event_outbox_processing_idx",
  "event_outbox_terminal_idx",
  "event_outbox_undelivered_idx",
];

const names = (record: Record<string, unknown>) => Object.keys(record).sort(byCode);

const notNull = (cols: Record<string, Column>) =>
  Object.values(cols)
    .filter((c) => c.is_nullable === "NO")
    .map((c) => c.column_name)
    .sort(byCode);

describe("event outbox migrations", () => {
  it("creates the table, its partial indexes and the idempotency index", async () => {
    await migrateTo(url, MIGRATIONS.first);

    const cols = await columns();
    expect(names(cols)).toEqual([...BASE_COLUMNS, "idempotencyKey"].sort(byCode));
    expect(notNull(cols)).toEqual(NOT_NULL);
    expect(cols.status!.column_default).toContain("pending");
    const idx = await indexes();
    expect(names(idx)).toEqual([...BASE_INDEXES, "event_outbox_idempotency_idx"].sort(byCode));
    expect(idx.event_outbox_drain_idx).toContain("(consumer, id, \"nextRetryAt\")");
    expect(idx.event_outbox_drain_idx).toMatch(/WHERE .*'pending'.*'retry'/);
    expect(idx.event_outbox_idempotency_idx).toContain("UNIQUE");
    expect(idx.event_outbox_idempotency_idx).toContain('"idempotencyKey" IS NOT NULL');
  });

  it("stamps updatedAt on every update", async () => {
    const stamps = await withClient(url, async (c) => {
      await c.query(
        `INSERT INTO event_outbox (consumer, "eventType", payload, "updatedAt")
         VALUES ('c', 't', '{}', now() - interval '1 day')`,
      );
      await c.query("UPDATE event_outbox SET attempts = 1");
      const { rows } = await c.query<{ fresh: boolean }>(
        `SELECT "updatedAt" > now() - interval '1 minute' AS fresh FROM event_outbox`,
      );
      await c.query("DELETE FROM event_outbox");
      return rows;
    });

    expect(stamps).toEqual([{ fresh: true }]);
  });

  it("adds a nullable eventId with a unique index on consumer and eventId", async () => {
    await migrateTo(url, MIGRATIONS.second);

    const cols = await columns();
    expect(names(cols)).toEqual([...BASE_COLUMNS, "eventId", "idempotencyKey"].sort(byCode));
    expect(cols.eventId!.is_nullable).toBe("YES");
    expect(cols.eventId!.column_default).toBeNull();
    const idx = await indexes();
    expect(names(idx)).toEqual(
      [...BASE_INDEXES, "event_outbox_idempotency_idx", "event_outbox_event_id_idx"].sort(byCode),
    );
    expect(idx.event_outbox_event_id_idx).toContain("UNIQUE");
    expect(idx.event_outbox_event_id_idx).toContain('(consumer, "eventId")');
    expect(idx.event_outbox_event_id_idx).not.toContain("WHERE");
  });

  it("makes eventId required with a default and drops idempotencyKey and its index", async () => {
    await migrateTo(url, MIGRATIONS.third);

    const cols = await columns();
    expect(names(cols)).toEqual([...BASE_COLUMNS, "eventId"].sort(byCode));
    expect(notNull(cols)).toEqual([...NOT_NULL, "eventId"].sort(byCode));
    expect(cols.eventId!.column_default).toBe("gen_random_uuid()");
    expect(names(await indexes())).toEqual([...BASE_INDEXES, "event_outbox_event_id_idx"].sort(byCode));
  });

  it("can be repeated, and records each migration once", async () => {
    await migrateTo(url, MIGRATIONS.third);
    await migrateTo(url, MIGRATIONS.second);
    await migrateTo(url, "latest");
    await migrateTo(url, `${MIGRATIONS.third}.ts`);

    const recorded = await withClient(url, (c) =>
      c.query<{ name: string }>("SELECT name FROM knex_migrations ORDER BY id"),
    );
    expect(recorded.rows.map((row) => row.name)).toEqual([
      `${MIGRATIONS.first}.ts`,
      `${MIGRATIONS.second}.ts`,
      `${MIGRATIONS.third}.ts`,
    ]);
  });

  it("rejects a name that is not a migration", async () => {
    await expect(migrateTo(url, "20990101000000_nothing")).rejects.toThrow(RangeError);
  });

  it("runs everything on a fresh database for \"latest\" and rolls back to nothing", async () => {
    const other = await freshDatabase("nf_test_target_migrations_latest");
    try {
      await migrateTo(other, "latest");
      const present = await withClient(other, (c) =>
        c.query("SELECT to_regclass('event_outbox') AS t"),
      );
      expect(present.rows[0].t).toBe("event_outbox");

      const db = knex({ client: "pg", connection: other });
      try {
        const directory = new URL("../../target/event-outbox/migrations", import.meta.url).pathname;
        await db.migrate.rollback({ directory }, true);
      } finally {
        await db.destroy();
      }
      const gone = await withClient(other, (c) =>
        c.query("SELECT to_regclass('event_outbox') AS t"),
      );
      expect(gone.rows[0].t).toBeNull();
    } finally {
      await dropTargetDatabase("nf_test_target_migrations_latest");
    }
  });

  it("restores the earlier schema when only the third migration is rolled back", async () => {
    const db = knex({ client: "pg", connection: url });
    try {
      const directory = new URL("../../target/event-outbox/migrations", import.meta.url).pathname;
      await db.migrate.down({ directory });
    } finally {
      await db.destroy();
    }

    const cols = await columns();
    expect(cols.eventId!.is_nullable).toBe("YES");
    expect(cols.eventId!.column_default).toBeNull();
    expect(cols.idempotencyKey!.is_nullable).toBe("YES");
    expect(await indexes()).toHaveProperty("event_outbox_idempotency_idx");
  });
});
