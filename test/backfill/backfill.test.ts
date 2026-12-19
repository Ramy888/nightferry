import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runBackfill, type BackfillPlan, type BatchReport } from "../../src/backfill/backfill.ts";
import { withCopy } from "../../src/rehearsal/copy.ts";
import {
  adminUrl,
  createTemplate,
  dropDatabase,
  holdLock,
  sleep,
  withClient,
} from "../rehearsal/support.ts";

const TEMPLATE = "nf_test_backfill_tpl";
const ROWS = 2_000;
const CHILD = fileURLToPath(new URL("./child.ts", import.meta.url));
let copies = 0;

beforeAll(() => createTemplate(TEMPLATE, ROWS));
afterAll(() => dropDatabase(TEMPLATE));

const copy = <T>(use: (url: string) => Promise<T>) =>
  withCopy(
    { adminUrl: adminUrl(), template: TEMPLATE, name: `nf_test_backfill_${copies++}` },
    async (url) => {
      await withClient(url, (c) => c.query("ALTER TABLE nf_items ADD COLUMN filled int"));
      return use(url);
    },
  );

const AUDIT_SQL = `
  CREATE TABLE nf_audit (id bigint);
  CREATE FUNCTION nf_audit_fn() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN INSERT INTO nf_audit VALUES (NEW.id); RETURN NEW; END $$;
  CREATE TRIGGER nf_audit_trg AFTER UPDATE ON nf_items
    FOR EACH ROW EXECUTE FUNCTION nf_audit_fn();`;

const plan = (overrides: Partial<BackfillPlan> = {}): BackfillPlan => ({
  id: "fill-filled",
  table: "nf_items",
  key: "id",
  set: "filled = qty * 2",
  where: "filled IS NULL",
  batchSize: 300,
  ...overrides,
});

const query = <R extends object>(url: string, sql: string) =>
  withClient(url, async (c) => (await c.query<R>(sql)).rows);

const unfilled = async (url: string) =>
  Number((await query<{ n: string }>(url, "SELECT count(*) AS n FROM nf_items WHERE filled IS NULL"))[0]!.n);

describe("runBackfill", () => {
  it("fills every row in batches and records the totals", () =>
    copy(async (url) => {
      const reports: BatchReport[] = [];
      const result = await runBackfill({
        url,
        plan: plan(),
        onBatch: (r) => void reports.push(r),
      });
      expect(result).toEqual({ batches: 7, rows: ROWS, resumedFromBatch: 0, alreadyFinished: false });
      expect(reports.map((r) => r.batch)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(reports.map((r) => r.rows)).toEqual([300, 300, 300, 300, 300, 300, 200]);
      expect(reports[0]).toMatchObject({ fromKey: "1", toKey: "300", resumed: false });
      expect(reports[6]).toMatchObject({ fromKey: "1801", toKey: "2000" });
      expect(await unfilled(url)).toBe(0);
      const wrong = await query(url, "SELECT 1 FROM nf_items WHERE filled <> qty * 2");
      expect(wrong).toEqual([]);
      const [row] = await query<{ batches: number; rows: string; end_key: string; finished: boolean }>(
        url,
        `SELECT batches, rows::text, end_key, finished_at IS NOT NULL AS finished
         FROM nightferry_backfill WHERE id = 'fill-filled'`,
      );
      expect(row).toEqual({ batches: 7, rows: "2000", end_key: "2000", finished: true });
    }));

  it("handles keys above 2^53 and gaps between keys without losing precision", () =>
    copy(async (url) => {
      const keys = ["9007199254740993", "9007199254740995", "9007199254740999", "9223372036854775806", "9223372036854775807"];
      await withClient(url, async (c) => {
        await c.query("CREATE TABLE nf_big (k bigint PRIMARY KEY, v int)");
        await c.query("INSERT INTO nf_big (k) SELECT unnest($1::bigint[])", [keys]);
      });
      const reports: BatchReport[] = [];
      const result = await runBackfill({
        url,
        plan: plan({ id: "big", table: "nf_big", key: "k", set: "v = 1", where: "v IS NULL", batchSize: 2 }),
        onBatch: (r) => void reports.push(r),
      });
      expect(result.rows).toBe(5);
      expect(reports.map((r) => [r.fromKey, r.toKey])).toEqual([
        [keys[0], keys[1]],
        [keys[2], keys[3]],
        [keys[4], keys[4]],
      ]);
      expect(await query(url, "SELECT 1 FROM nf_big WHERE v IS NULL")).toEqual([]);
    }));

  it("finishes at once when the table has no rows", () =>
    copy(async (url) => {
      await withClient(url, (c) => c.query("TRUNCATE nf_items"));
      const result = await runBackfill({ url, plan: plan() });
      expect(result).toEqual({ batches: 0, rows: 0, resumedFromBatch: 0, alreadyFinished: false });
      const again = await runBackfill({ url, plan: plan() });
      expect(again.alreadyFinished).toBe(true);
    }));

  it("leaves rows that the where clause skips alone and still finishes", () =>
    copy(async (url) => {
      const result = await runBackfill({ url, plan: plan({ where: "qty < 50" }) });
      expect(result.rows).toBe(1_000);
      expect(await unfilled(url)).toBe(1_000);
    }));

  it("ignores rows inserted after the backfill began", () =>
    copy(async (url) => {
      let inserted = false;
      await runBackfill({
        url,
        plan: plan(),
        onBatch: async () => {
          if (inserted) return;
          inserted = true;
          await withClient(url, (c) => c.query("INSERT INTO nf_items (qty) VALUES (7)"));
        },
      });
      expect(await unfilled(url)).toBe(1);
    }));

  it("runs a finished plan again as alreadyFinished with zero updates", () =>
    copy(async (url) => {
      await runBackfill({ url, plan: plan() });
      await withClient(url, (c) => c.query(AUDIT_SQL));
      const result = await runBackfill({ url, plan: plan(), onBatch: () => { throw new Error("no batch expected"); } });
      expect(result).toEqual({ batches: 7, rows: ROWS, resumedFromBatch: 7, alreadyFinished: true });
      expect(await query(url, "SELECT 1 FROM nf_audit")).toEqual([]);
    }));

  it("refuses to resume under the same id with a different plan", () =>
    copy(async (url) => {
      await runBackfill({ url, plan: plan() });
      await expect(runBackfill({ url, plan: plan({ batchSize: 100 }) })).rejects.toThrow(
        /different plan/,
      );
      await expect(runBackfill({ url, plan: plan({ set: "filled = 0" }) })).rejects.toThrow(
        /different plan/,
      );
    }));

  it("refuses a second runner for the same id and lets one for another id through", () =>
    copy(async (url) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let reached!: () => void;
      const inBatch = new Promise<void>((resolve) => (reached = resolve));
      const first = runBackfill({
        url,
        plan: plan(),
        onBatch: async () => {
          reached();
          await gate;
        },
      });
      await inBatch;
      try {
        await expect(runBackfill({ url, plan: plan(), lockWaitMs: 150 })).rejects.toThrow(
          /already running/,
        );
        const other = await runBackfill({
          url,
          plan: plan({ id: "other", set: "note = 'other'", where: "note = 'seed'" }),
        });
        expect(other.rows).toBe(ROWS);
      } finally {
        release();
      }
      expect((await first).rows).toBe(ROWS);
    }));

  it("waits for a lock still held by a dying session, then proceeds", () =>
    copy(async (url) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let reached!: () => void;
      const inBatch = new Promise<void>((resolve) => (reached = resolve));
      const first = runBackfill({
        url,
        plan: plan(),
        onBatch: async () => {
          reached();
          await gate;
        },
      });
      await inBatch;
      const second = runBackfill({ url, plan: plan(), lockWaitMs: 5_000 });
      await sleep(250);
      release();
      await first;
      const result = await second;
      expect(result.alreadyFinished).toBe(true);
    }));

  it("retries a batch blocked by another session's lock until it is released", () =>
    copy(async (url) => {
      const pauses: number[] = [];
      const lock = await holdLock(url, "ACCESS EXCLUSIVE");
      let settled = false;
      const run = runBackfill({
        url,
        plan: plan(),
        lockTimeoutMs: 50,
        sleep: async (ms) => {
          pauses.push(ms);
          await sleep(ms);
        },
      }).finally(() => (settled = true));
      await sleep(500);
      expect(settled).toBe(false);
      await lock.release();
      const result = await run;
      expect(result.rows).toBe(ROWS);
      expect(pauses.length).toBeGreaterThanOrEqual(2);
      expect(pauses).toEqual([...pauses].sort((a, b) => a - b));
      expect(pauses.at(-1)!).toBeGreaterThan(pauses[0]!);
      expect(await unfilled(url)).toBe(0);
    }));

  it("gives up with the lock error after the allowed retries and keeps the committed batch", () =>
    copy(async (url) => {
      let lock: Awaited<ReturnType<typeof holdLock>> | undefined;
      try {
        await expect(
          runBackfill({
            url,
            plan: plan(),
            lockTimeoutMs: 30,
            retries: 1,
            sleep: async () => undefined,
            onBatch: async () => {
              lock ??= await holdLock(url, "ACCESS EXCLUSIVE");
            },
          }),
        ).rejects.toMatchObject({ code: "55P03" });
      } finally {
        await lock?.release();
      }
      const [row] = await query<{ batches: number; rows: string }>(
        url,
        "SELECT batches, rows::text FROM nightferry_backfill",
      );
      expect(row).toEqual({ batches: 1, rows: "300" });
      expect(await unfilled(url)).toBe(ROWS - 300);
    }));

  it("does not retry an error that is not about locks", () =>
    copy(async (url) => {
      let sleeps = 0;
      await expect(
        runBackfill({
          url,
          plan: plan({ set: "filled = 1 / 0" }),
          sleep: async () => void sleeps++,
        }),
      ).rejects.toMatchObject({ code: "22012" });
      expect(sleeps).toBe(0);
    }));

  it("pauses between batches but not after the last one", () =>
    copy(async (url) => {
      const pauses: number[] = [];
      await runBackfill({
        url,
        plan: plan({ batchSize: 1_000 }),
        pauseMs: 7,
        sleep: async (ms) => void pauses.push(ms),
      });
      expect(pauses).toEqual([7]);
    }));

  it("rejects a plan that cannot work", async () => {
    await expect(runBackfill({ url: "unused", plan: plan({ batchSize: 0 }) })).rejects.toThrow(RangeError);
    await expect(runBackfill({ url: "unused", plan: plan({ id: "" }) })).rejects.toThrow(RangeError);
  });

  it("survives kill -9: every row is updated exactly once and the rerun starts at the next batch", () =>
    copy(async (url) => {
      await withClient(url, (c) => c.query(AUDIT_SQL));
      const killedAfter = await runUntilKilled(url, plan({ batchSize: 50 }), 3);
      expect(killedAfter).toBeGreaterThanOrEqual(3);

      const [before] = await query<{ batches: number; last_key: string; rows: string; finished_at: Date | null }>(
        url,
        "SELECT batches, last_key, rows::text, finished_at FROM nightferry_backfill",
      );
      expect(before!.finished_at).toBeNull();
      expect(before!.batches).toBeGreaterThanOrEqual(killedAfter);
      expect(before!.batches).toBeLessThan(40);

      const reports: BatchReport[] = [];
      const result = await runBackfill({
        url,
        plan: plan({ batchSize: 50 }),
        onBatch: (r) => void reports.push(r),
      });
      expect(result.resumedFromBatch).toBe(before!.batches);
      expect(result).toMatchObject({ batches: 40, rows: ROWS, alreadyFinished: false });
      expect(reports[0]).toMatchObject({
        batch: before!.batches + 1,
        fromKey: String(Number(before!.last_key) + 1),
        resumed: true,
      });

      const perRow = await query<{ id: string; n: string }>(
        url,
        "SELECT id::text, count(*)::text AS n FROM nf_audit GROUP BY id",
      );
      expect(perRow).toHaveLength(ROWS);
      expect(perRow.every((r) => r.n === "1")).toBe(true);
      const [log] = await query<{ rows: string }>(url, "SELECT rows::text FROM nightferry_backfill");
      expect(Number(log!.rows)).toBe(ROWS);
      expect(await unfilled(url)).toBe(0);
    }));

  it("survives kill -9 mid-batch: the rows and the progress row of a batch commit together", () =>
    copy(async (url) => {
      const GATE = 4242;
      const batchSize = 50;
      const interrupted = 3;
      const committed = (interrupted - 1) * batchSize;
      // Creates nightferry_backfill through the code under test, so the trigger below can sit on it.
      await runBackfill({ url, plan: plan({ id: "bootstrap", where: "false", batchSize: ROWS }) });
      await withClient(url, (c) =>
        c.query(
          `DELETE FROM nightferry_backfill;
           ${AUDIT_SQL}
           CREATE FUNCTION nf_gate_fn() RETURNS trigger LANGUAGE plpgsql AS
             $$ BEGIN PERFORM pg_advisory_xact_lock(${GATE}); RETURN NEW; END $$;
           CREATE TRIGGER nf_gate_trg BEFORE UPDATE ON nightferry_backfill
             FOR EACH ROW WHEN (OLD.batches = ${interrupted - 1} AND NEW.batches = ${interrupted})
             EXECUTE FUNCTION nf_gate_fn();`,
        ),
      );
      const state = () =>
        query<{ batches: number; last_key: string; audited: string; unfilled: string }>(
          url,
          `SELECT (SELECT batches FROM nightferry_backfill) AS batches,
                  (SELECT last_key FROM nightferry_backfill) AS last_key,
                  (SELECT count(*) FROM nf_audit)::text AS audited,
                  (SELECT count(*) FROM nf_items WHERE filled IS NULL)::text AS unfilled`,
        ).then(([row]) => row!);
      const atBatchStart = {
        batches: interrupted - 1,
        last_key: String(committed),
        audited: String(committed),
        unfilled: String(ROWS - committed),
      };

      const child = spawnChild(url, plan({ batchSize }));
      try {
        const exited = new Promise<NodeJS.Signals | null>((resolve) =>
          child.once("exit", (_code, signal) => resolve(signal)),
        );
        const waiting = await withClient(url, async (holder) => {
          await holder.query("SELECT pg_advisory_lock($1)", [GATE]);
          // Not granted yet means the child updated its rows and is stuck writing the progress row.
          const pids: { pid: number; query: string }[] = [];
          await waitUntil("the child to wait on the gate", async () => {
            const { rows } = await holder.query<{ pid: number; query: string }>(
              `SELECT l.pid, a.query FROM pg_locks l JOIN pg_stat_activity a USING (pid)
               WHERE l.locktype = 'advisory' AND NOT l.granted
                 AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
            );
            pids.splice(0, pids.length, ...rows);
            return rows.length > 0;
          });
          const [session] = pids;
          expect(await state()).toEqual(atBatchStart);
          child.kill("SIGKILL");
          expect(await exited).toBe("SIGKILL");
          await holder.query("SELECT pg_advisory_unlock($1)", [GATE]);
          await waitUntil("the killed session to disappear", async () => {
            const { rowCount } = await holder.query(
              "SELECT 1 FROM pg_stat_activity WHERE pid = $1",
              [session!.pid],
            );
            return rowCount === 0;
          });
          return session!;
        });
        expect(waiting.query).toMatch(/UPDATE nightferry_backfill/);
      } finally {
        child.kill("SIGKILL");
      }

      expect(await state()).toEqual(atBatchStart);

      await withClient(url, (c) => c.query("DROP TRIGGER nf_gate_trg ON nightferry_backfill"));
      const reports: BatchReport[] = [];
      const result = await runBackfill({
        url,
        plan: plan({ batchSize }),
        onBatch: (r) => void reports.push(r),
      });
      expect(result).toMatchObject({ batches: ROWS / batchSize, rows: ROWS, resumedFromBatch: interrupted - 1 });
      expect(reports[0]).toEqual({
        batch: interrupted,
        fromKey: String(committed + 1),
        toKey: String(committed + batchSize),
        rows: batchSize,
        resumed: true,
      });
      const perRow = await query<{ n: string }>(
        url,
        "SELECT count(*)::text AS n FROM nf_audit GROUP BY id",
      );
      expect(perRow).toHaveLength(ROWS);
      expect(perRow.every((r) => r.n === "1")).toBe(true);
      expect(await unfilled(url)).toBe(0);
    }));
});

async function waitUntil(what: string, check: () => Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

function spawnChild(url: string, forPlan: BackfillPlan) {
  return spawn(process.execPath, [CHILD, url, JSON.stringify(forPlan), "25"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
}

/** Runs the backfill in a child process and SIGKILLs it once `batches` have committed. */
function runUntilKilled(url: string, forPlan: BackfillPlan, batches: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawnChild(url, forPlan);
    let seen = 0;
    let killed = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      seen += chunk.split("\n").filter((l) => l.startsWith("batch ")).length;
      if (seen >= batches && !killed) {
        killed = true;
        child.kill("SIGKILL");
      }
    });
    child.on("error", reject);
    child.on("exit", (_code, signal) => {
      if (signal === "SIGKILL" && killed) resolve(seen);
      else reject(new Error(`child ended before it could be killed (signal ${signal})`));
    });
  });
}
