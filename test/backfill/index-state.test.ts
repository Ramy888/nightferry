import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureIndex } from "../../src/backfill/index-state.ts";
import { withCopy } from "../../src/rehearsal/copy.ts";
import { adminUrl, createTemplate, dropDatabase, waitUntil, withClient } from "../rehearsal/support.ts";

const TEMPLATE = "nf_test_index_tpl";
let copies = 0;

beforeAll(() => createTemplate(TEMPLATE, 500));
afterAll(() => dropDatabase(TEMPLATE));

const copy = <T>(use: (url: string) => Promise<T>) =>
  withCopy(
    { adminUrl: adminUrl(), template: TEMPLATE, name: `nf_test_index_${copies++}` },
    use,
  );

const CREATE = "CREATE INDEX CONCURRENTLY nf_qty_idx ON nf_items (qty)";

const ensure = (url: string, createSql = CREATE, waitMs = 2_000) =>
  withClient(url, (client) => ensureIndex({ client, name: "nf_qty_idx", createSql, waitMs, pollMs: 20 }));

const state = (url: string) =>
  withClient(url, async (c) =>
    (
      await c.query<{ valid: boolean; def: string }>(
        `SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def
         FROM pg_index i WHERE i.indexrelid = to_regclass('nf_qty_idx')`,
      )
    ).rows,
  );

const buildStarted = (url: string) =>
  withClient(url, (c) =>
    waitUntil("the index build to start", async () => {
      const { rowCount } = await c.query(
        "SELECT 1 FROM pg_stat_progress_create_index WHERE index_relid = to_regclass('nf_qty_idx')",
      );
      return rowCount === 1;
    }),
  );

describe("ensureIndex", () => {
  it("creates a missing index", () =>
    copy(async (url) => {
      expect(await ensure(url)).toBe("created");
      expect(await state(url)).toEqual([{ valid: true, def: expect.stringContaining("(qty)") }]);
    }));

  it("adopts a valid index with the same definition, however it is spelled", () =>
    copy(async (url) => {
      await ensure(url);
      expect(await ensure(url)).toBe("adopted");
      expect(
        await ensure(url, 'create index concurrently if not exists "nf_qty_idx" on public.nf_items using btree (qty);'),
      ).toBe("adopted");
    }));

  it("drops an invalid index left by a failed build and rebuilds it", () =>
    copy(async (url) => {
      await expect(
        ensure(url, "CREATE UNIQUE INDEX CONCURRENTLY nf_qty_idx ON nf_items (qty)"),
      ).rejects.toMatchObject({ code: "23505" });
      expect(await state(url)).toEqual([{ valid: false, def: expect.stringContaining("UNIQUE") }]);

      expect(await ensure(url)).toBe("rebuilt");
      const [after] = await state(url);
      expect(after!.valid).toBe(true);
      expect(after!.def).not.toContain("UNIQUE");
    }));

  it("waits for a build in progress and adopts the result", () =>
    copy(async (url) => {
      const writer = new Client({ connectionString: url });
      const builder = new Client({ connectionString: url });
      await writer.connect();
      await builder.connect();
      try {
        await writer.query("BEGIN");
        await writer.query("INSERT INTO nf_items (qty) VALUES (1)");
        const build = builder.query(CREATE);
        await buildStarted(url);

        let waits = 0;
        const outcome = await withClient(url, (client) =>
          ensureIndex({
            client,
            name: "nf_qty_idx",
            createSql: CREATE,
            waitMs: 2_000,
            sleep: async () => {
              waits++;
              await writer.query("COMMIT");
              await build;
            },
          }),
        );
        expect(outcome).toBe("adopted");
        expect(waits).toBe(1);
      } finally {
        await writer.end();
        await builder.end();
      }
    }));

  it("gives up when a build outlasts the wait", () =>
    copy(async (url) => {
      const writer = new Client({ connectionString: url });
      const builder = new Client({ connectionString: url });
      await writer.connect();
      await builder.connect();
      try {
        await writer.query("BEGIN");
        await writer.query("INSERT INTO nf_items (qty) VALUES (1)");
        const build = builder.query(CREATE);
        await buildStarted(url);
        await expect(ensure(url, CREATE, 100)).rejects.toThrow(/still being built/);
        await writer.query("COMMIT");
        await build;
      } finally {
        await writer.end();
        await builder.end();
      }
    }));

  it("refuses an index of that name on a different table", () =>
    copy(async (url) => {
      await withClient(url, async (c) => {
        await c.query("CREATE TABLE nf_other (qty int)");
        await c.query("CREATE INDEX nf_qty_idx ON nf_other (qty)");
      });
      await expect(ensure(url)).rejects.toThrow(/on table nf_other, not nf_items/);
      expect(await state(url)).toHaveLength(1);
    }));

  it("refuses to adopt a valid index with a different definition", () =>
    copy(async (url) => {
      await ensure(url, "CREATE UNIQUE INDEX CONCURRENTLY nf_qty_idx ON nf_items (id)");
      await expect(ensure(url)).rejects.toThrow(/different definition/);
      await expect(
        ensure(url, "CREATE INDEX CONCURRENTLY nf_qty_idx ON nf_items (id) WHERE qty > 5"),
      ).rejects.toThrow(/different definition/);
    }));

  it("refuses SQL it cannot tell the table of", () =>
    copy(async (url) => {
      await ensure(url);
      await expect(ensure(url, "REINDEX nf_qty_idx")).rejects.toThrow(/which table/);
    }));

  it("reports SQL that leaves no valid index behind", () =>
    copy(async (url) => {
      await expect(ensure(url, "SELECT 1")).rejects.toThrow(/not valid after it was built/);
    }));
});
