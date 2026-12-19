import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCopy } from "../../src/rehearsal/copy.ts";
import { databaseUrl } from "../../src/rehearsal/db.ts";
import {
  startWriters,
  type WriteStatement,
} from "../../src/rehearsal/writers.ts";
import {
  adminUrl,
  createTemplate,
  dropDatabase,
  holdLock,
  sleep,
  waitUntil,
  withClient,
} from "./support.ts";

const TEMPLATE = "nf_test_writers_tpl";
let copies = 0;

beforeAll(() => createTemplate(TEMPLATE));
afterAll(() => dropDatabase(TEMPLATE));

const copy = <T>(use: (url: string) => Promise<T>) =>
  withCopy(
    {
      adminUrl: adminUrl(),
      template: TEMPLATE,
      name: `nf_test_writers_${copies++}`,
    },
    use,
  );

const insert: WriteStatement = {
  name: "insert",
  sql: "INSERT INTO nf_items (qty, note) VALUES ($1, 'w')",
  params: (n) => [n],
};

describe("startWriters", () => {
  it("records every attempt and runs each statement with its attempt number", () =>
    copy(async (url) => {
      const writers = await startWriters({ url, statements: [insert], pauseMs: 2 });
      await waitUntil("six attempts", () => writers.snapshot().insert!.attempts > 5);
      const stats = (await writers.stop()).insert!;

      expect(stats.attempts).toBeGreaterThan(5);
      expect(stats.successes).toBe(stats.attempts);
      expect(stats.errors).toEqual({});
      expect(stats.p50Ms).toBeLessThanOrEqual(stats.p99Ms);
      expect(stats.p99Ms).toBeLessThanOrEqual(stats.maxMs);

      const { rows } = await withClient(url, (c) =>
        c.query<{ n: number; d: number }>(
          "SELECT count(*)::int AS n, count(DISTINCT qty)::int AS d FROM nf_items WHERE note = 'w'",
        ),
      );
      expect(rows[0]).toEqual({ n: stats.successes, d: stats.successes });
    }));

  it("counts failures per SQLSTATE", () =>
    copy(async (url) => {
      const writers = await startWriters({
        url,
        pauseMs: 2,
        statements: [
          { name: "missing", sql: "SELECT * FROM nf_nowhere" },
          {
            name: "duplicate",
            sql: "INSERT INTO nf_items (id, qty) OVERRIDING SYSTEM VALUE VALUES (1, 1)",
          },
        ],
      });
      await waitUntil("two attempts of each", () =>
        Object.values(writers.snapshot()).every(({ attempts }) => attempts >= 2),
      );
      const stats = await writers.stop();

      expect(stats.missing!.successes).toBe(0);
      expect(stats.missing!.errors).toEqual({ "42P01": stats.missing!.attempts });
      expect(stats.duplicate!.errors).toEqual({ "23505": stats.duplicate!.attempts });
    }));

  it("counts an attempt still waiting at stop() with its real final latency", () =>
    copy(async (url) => {
      const lock = await holdLock(url, "ACCESS EXCLUSIVE");
      const writers = await startWriters({ url, statements: [insert], pauseMs: 2 });
      await sleep(100);
      const stopping = writers.stop();
      await sleep(200);
      await lock.release();
      const stats = (await stopping).insert!;

      expect(stats.attempts).toBeGreaterThanOrEqual(1);
      expect(stats.maxMs).toBeGreaterThanOrEqual(250);
    }));

  it("mark() discards what was recorded before it", () =>
    copy(async (url) => {
      const lock = await holdLock(url, "ACCESS EXCLUSIVE");
      let clock = 0;
      const writers = await startWriters({ url, statements: [insert], pauseMs: 2, now: () => clock });
      const attempted = () => writers.snapshot().insert!.attempts > 0;
      clock = 1_000;
      await lock.release();
      await waitUntil("the blocked attempt to end", attempted);
      const baseline = writers.snapshot().insert!;
      writers.mark();
      expect(writers.snapshot().insert!.attempts).toBe(0);
      await waitUntil("an attempt after the mark", attempted);
      const after = (await writers.stop()).insert!;

      expect(baseline.maxMs).toBe(1_000);
      expect(after.attempts).toBeGreaterThan(0);
      expect(after.maxMs).toBe(0);
    }));

  it("settle() waits for an attempt that began after the call", () =>
    copy(async (url) => {
      const lock = await holdLock(url, "ACCESS EXCLUSIVE");
      const writers = await startWriters({ url, statements: [insert], pauseMs: 2 });
      await sleep(100);
      const released = sleep(200).then(() => lock.release());
      await writers.settle();
      const attempts = writers.snapshot().insert!.attempts;
      await released;
      await writers.stop();

      expect(attempts).toBeGreaterThanOrEqual(2);
    }));

  it("gives up on a blocked attempt after drainMs and reports it as unfinished", () =>
    copy(async (url) => {
      const lock = await holdLock(url, "ACCESS EXCLUSIVE");
      try {
        const writers = await startWriters({
          url,
          statements: [insert],
          pauseMs: 2,
          drainMs: 100,
        });
        await sleep(50);
        const stats = (await writers.stop()).insert!;

        expect(stats.errors.unfinished).toBeGreaterThanOrEqual(1);
        expect(stats.successes).toBe(0);
        expect(stats.maxMs).toBeGreaterThanOrEqual(90);
      } finally {
        await lock.release();
      }
    }));

  it("throws, leaving nothing open, when a connection cannot be made", async () => {
    await expect(
      startWriters({
        url: databaseUrl(adminUrl(), "nf_test_no_such_db"),
        statements: [insert, { ...insert, name: "second" }],
        pauseMs: 1,
      }),
    ).rejects.toThrow(/does not exist/);
  });

  it.each([
    ["no statements", [], 1],
    ["duplicate names", [insert, insert], 1],
    ["a negative pause", [insert], -1],
  ] as const)("rejects %s", async (_label, statements, pauseMs) => {
    await expect(
      startWriters({ url: adminUrl(), statements: [...statements], pauseMs }),
    ).rejects.toThrow(RangeError);
  });
});
