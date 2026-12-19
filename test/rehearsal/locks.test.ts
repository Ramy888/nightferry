import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCopy } from "../../src/rehearsal/copy.ts";
import { relfilenodes, watchLocks } from "../../src/rehearsal/locks.ts";
import {
  adminUrl,
  countLooks,
  createTemplate,
  dropDatabase,
  holdLock,
  sleep,
  waitUntil,
  waitUntilBlocked,
  withClient,
} from "./support.ts";

const TEMPLATE = "nf_test_locks_tpl";
let copies = 0;

beforeAll(() => createTemplate(TEMPLATE));
afterAll(() => dropDatabase(TEMPLATE));

const copy = <T>(use: (url: string) => Promise<T>) =>
  withCopy(
    {
      adminUrl: adminUrl(),
      template: TEMPLATE,
      name: `nf_test_locks_${copies++}`,
    },
    use,
  );

/** Watches until it has seen one insert blocked for at least 100 ms. */
async function watchBlocked(url: string, ...modes: string[]) {
  const looks = countLooks(20);
  const watch = await watchLocks({ url, everyMs: 20, sleep: looks.sleep });
  const lock = await holdLock(url, ...modes);
  const blocked = withClient(url, (c) =>
    c.query("INSERT INTO nf_items (qty) VALUES (1)"),
  );
  await waitUntilBlocked(url, 100);
  await looks.next();
  await lock.release();
  await blocked;
  return watch.stop();
}

describe("watchLocks", () => {
  it("names the table, the blocking mode and how long the wait lasted", () =>
    copy(async (url) => {
      const locks = await watchBlocked(url, "ACCESS EXCLUSIVE");
      expect(Object.keys(locks)).toEqual(["nf_items"]);
      expect(locks.nf_items!.mode).toBe("AccessExclusiveLock");
      expect(locks.nf_items!.maxWaitMs).toBeGreaterThanOrEqual(100);
    }));

  it("reports the strongest mode a blocking session holds", () =>
    copy(async (url) => {
      const locks = await watchBlocked(url, "ACCESS SHARE", "SHARE");
      expect(locks.nf_items!.mode).toBe("ShareLock");
    }));

  it("records nothing when nobody blocks anybody", () =>
    copy(async (url) => {
      const looks = countLooks(10);
      const watch = await watchLocks({ url, everyMs: 10, sleep: looks.sleep });
      await withClient(url, (c) => c.query("INSERT INTO nf_items (qty) VALUES (1)"));
      await looks.next();
      expect(await watch.stop()).toEqual({});
    }));

  it("throws from stop() when the watch lost its connection", () =>
    copy(async (url) => {
      let looked!: () => void;
      const firstLook = new Promise<void>((resolve) => (looked = resolve));
      let lookAgain!: () => void;
      const gate = new Promise<void>((resolve) => (lookAgain = resolve));
      const watch = await watchLocks({
        url,
        everyMs: 10,
        sleep: () => {
          looked();
          return gate;
        },
      });
      await firstLook;
      await withClient(url, async (c) => {
        const others = "FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()";
        const { rowCount } = await c.query(
          `SELECT pg_terminate_backend(pid) ${others} AND query LIKE '%pg_blocking_pids%'`,
        );
        expect(rowCount).toBe(1);
        await waitUntil("the watch's session to end", async () =>
          (await c.query(`SELECT 1 ${others} AND query LIKE '%pg_blocking_pids%'`)).rowCount === 0,
        );
      });
      lookAgain();
      // stop() before the loop goes on would end it without another look.
      await sleep(0);
      await expect(watch.stop()).rejects.toThrow();
    }));

  it("rejects a sampling interval that is not positive", async () => {
    await expect(watchLocks({ url: adminUrl(), everyMs: 0 })).rejects.toThrow(
      RangeError,
    );
  });
});

describe("relfilenodes", () => {
  const read = (url: string) => withClient(url, relfilenodes);

  it("lists ordinary user tables only", () =>
    copy(async (url) => {
      const nodes = await read(url);
      expect(Object.keys(nodes)).toEqual(["nf_items"]);
      expect(nodes.nf_items).toBeGreaterThan(0);
    }));

  it("changes when the table is rewritten but not when a nullable column is added", () =>
    copy(async (url) => {
      const before = await read(url);
      await withClient(url, (c) => c.query("ALTER TABLE nf_items ADD COLUMN extra text"));
      expect(await read(url)).toEqual(before);

      await withClient(url, (c) =>
        c.query("ALTER TABLE nf_items ALTER COLUMN qty TYPE bigint"),
      );
      expect((await read(url)).nf_items).not.toBe(before.nf_items);
    }));
});
