import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rehearse, type RehearseOptions } from "../../src/rehearsal/rehearse.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import {
  adminUrl,
  countLooks,
  createTemplate,
  databaseExists,
  dropDatabase,
  waitUntilBlocked,
  withClient,
} from "./support.ts";

const TEMPLATE = "nf_test_rehearse_tpl";
let copies = 0;

beforeAll(() => createTemplate(TEMPLATE));
afterAll(() => dropDatabase(TEMPLATE));

const writers: WriteStatement[] = [
  {
    name: "insert",
    sql: "INSERT INTO nf_items (qty, note) VALUES ($1, 'w')",
    params: (n) => [n],
  },
  {
    name: "update",
    sql: "UPDATE nf_items SET qty = qty + 1 WHERE id = $1",
    params: (n) => [(n % 20_000) + 1],
  },
];

const run = (
  migrate: (url: string) => Promise<unknown>,
  extra: Partial<RehearseOptions> = {},
) =>
  rehearse({
    adminUrl: adminUrl(),
    template: TEMPLATE,
    copyName: `nf_test_rehearse_${copies++}`,
    writers,
    migrate,
    baselineMs: 200,
    ...extra,
  });

const sql = (statement: string) => (url: string) =>
  withClient(url, (c) => c.query(statement));

const LOCK_EVERY_MS = 20;

describe("rehearse", () => {
  it("measures the writers blocked by an ACCESS EXCLUSIVE migration and names the table", async () => {
    const looks = countLooks(LOCK_EVERY_MS);
    const result = await run(
      (url) =>
        withClient(url, async (c) => {
          await c.query("BEGIN");
          await c.query("LOCK TABLE nf_items IN ACCESS EXCLUSIVE MODE");
          await waitUntilBlocked(url, 400);
          await looks.next();
          await c.query("COMMIT");
        }),
      { lockEveryMs: LOCK_EVERY_MS, sleep: looks.sleep },
    );

    expect(result.outcome).toEqual({ status: "completed" });
    expect(result.longestBlockedWriteMs).toBeGreaterThanOrEqual(350);
    expect(result.durationMs).toBeGreaterThanOrEqual(350);
    expect(result.locks.nf_items!.mode).toBe("AccessExclusiveLock");
    expect(result.locks.nf_items!.maxWaitMs).toBeGreaterThanOrEqual(100);
    expect(result.writers.insert!.attempts).toBeGreaterThan(0);
  });

  it("sees no writer wait for a lock during CREATE INDEX CONCURRENTLY", async () => {
    const result = await run(sql("CREATE INDEX CONCURRENTLY nf_items_qty ON nf_items (qty)"));

    expect(result.outcome).toEqual({ status: "completed" });
    expect(result.locks).toEqual({});
    expect(result.rewrittenTables).toEqual([]);
    expect(result.writerErrors).toEqual({});
  });

  it("reports a failing migration as a result and drops the copy", async () => {
    const copyName = "nf_test_rehearse_failing";
    const result = await run(sql("SELECT * FROM nf_nowhere"), { copyName });

    expect(result.outcome).toMatchObject({
      status: "failed",
      sqlstate: "42P01",
      message: expect.stringContaining("nf_nowhere"),
    });
    expect(await databaseExists(copyName)).toBe(false);
  });

  it("reports a column type change as a rewrite", async () => {
    const result = await run(sql("ALTER TABLE nf_items ALTER COLUMN qty TYPE bigint"));
    expect(result.outcome).toEqual({ status: "completed" });
    expect(result.rewrittenTables).toEqual(["nf_items"]);
  });

  it("does not report adding a nullable column as a rewrite", async () => {
    const result = await run(sql("ALTER TABLE nf_items ADD COLUMN extra text"));
    expect(result.outcome).toEqual({ status: "completed" });
    expect(result.rewrittenTables).toEqual([]);
  });

  it("returns plain JSON including the row check's answer", async () => {
    const result = await run(sql("SELECT 1"), {
      rowCheck: (url) =>
        withClient(url, async (c) => {
          const { rows } = await c.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM nf_items",
          );
          return { rows: rows[0]!.n };
        }),
    });

    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(result.rowCheck).toEqual({
      rows: expect.any(Number),
    });
    expect((result.rowCheck as { rows: number }).rows).toBeGreaterThanOrEqual(20_000);
  });

  it("keeps the baseline going until every writer has succeeded once, and counts its longest write", async () => {
    const result = await run(sql("SELECT 1"), {
      baselineMs: 0,
      writers: [
        ...writers,
        {
          name: "late",
          sql: "SELECT 1 / $1::int, pg_sleep($2)",
          params: (n) => [n < 4 ? 0 : 1, n === 4 ? 0.3 : 0],
        },
      ],
    });

    expect(result.outcome).toEqual({ status: "completed" });
    expect(result.baselineMaxMs).toBeGreaterThanOrEqual(290);
    expect(result.writerErrors).toEqual({});
  });

  it("gives up at the limit on a writer whose first attempt never ends, and says how long it waited", async () => {
    let clock = 0;
    const failure = await run(sql("SELECT 1"), {
      baselineMs: 200,
      baselineLimitMs: 1_000,
      writers: [{ name: "stuck", sql: "SELECT pg_sleep(600)" }],
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        await new Promise((resolve) => setImmediate(resolve));
      },
    }).catch((error: Error) => error.message);

    expect(failure).toBe(
      'writer "stuck" never succeeded during the 1200 ms baseline (0 attempts, errors {}); nothing was measured',
    );
  });

  it("does not wait for the limit once a writer was refused 20 times", async () => {
    const failure = await run(sql("SELECT 1"), {
      baselineMs: 0,
      baselineLimitMs: 3_600_000,
      writers: [...writers, { name: "refused", sql: "SELECT * FROM nf_nowhere" }],
    }).catch((error: Error) => error.message);

    const attempts = /^writer "refused" never succeeded .*\((\d+) attempts, errors \{"42P01":\1\}\)/.exec(String(failure))?.[1];
    expect(Number(attempts)).toBeGreaterThanOrEqual(20);
  });

  it("throws, and drops the copy, when a writer never succeeds in the baseline", async () => {
    const copyName = "nf_test_rehearse_broken_writer";
    await expect(
      run(sql("SELECT 1"), {
        copyName,
        writers: [{ name: "broken", sql: "SELECT * FROM nf_nowhere" }],
      }),
    ).rejects.toThrow(/writer "broken" never succeeded/);
    expect(await databaseExists(copyName)).toBe(false);
  });

  it("throws, and drops the copy, when the migration fails outside SQL", async () => {
    const copyName = "nf_test_rehearse_harness_error";
    await expect(
      run(
        async () => {
          throw new Error("cannot reach the migration tool");
        },
        { copyName },
      ),
    ).rejects.toThrow("cannot reach the migration tool");
    expect(await databaseExists(copyName)).toBe(false);
  });

  it("refuses a copy name without the nf_ prefix and a negative baseline", async () => {
    await expect(run(sql("SELECT 1"), { copyName: "public" })).rejects.toThrow(
      /nf_/,
    );
    await expect(run(sql("SELECT 1"), { baselineMs: -1 })).rejects.toThrow(
      RangeError,
    );
    await expect(run(sql("SELECT 1"), { baselineLimitMs: -1 })).rejects.toThrow(
      RangeError,
    );
  });
});
