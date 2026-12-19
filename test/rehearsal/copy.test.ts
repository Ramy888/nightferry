import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCopy } from "../../src/rehearsal/copy.ts";
import {
  adminUrl,
  asAdmin,
  createTemplate,
  databaseExists,
  dropDatabase,
  urlFor,
  withClient,
} from "./support.ts";

const TEMPLATE = "nf_test_copy_tpl";

beforeAll(() => createTemplate(TEMPLATE));
afterAll(() => dropDatabase(TEMPLATE));

const options = (name: string) => ({
  adminUrl: adminUrl(),
  template: TEMPLATE,
  name,
});

const count = (url: string) =>
  withClient(url, async (c) => {
    const { rows } = await c.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM nf_items",
    );
    return rows[0]!.n;
  });

describe("withCopy", () => {
  it("hands use a private copy of the template and drops it afterwards", async () => {
    const name = "nf_test_copy_basic";
    const seen = await withCopy(options(name), async (url) => {
      const before = await count(url);
      await withClient(url, (c) => c.query("DELETE FROM nf_items"));
      expect(await databaseExists(name)).toBe(true);
      return before;
    });
    expect(seen).toBe(20_000);
    expect(await databaseExists(name)).toBe(false);
    expect(await count(urlFor(TEMPLATE))).toBe(20_000);
  });

  it("drops the copy and rethrows when use fails", async () => {
    const name = "nf_test_copy_throws";
    await expect(
      withCopy(options(name), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await databaseExists(name)).toBe(false);
  });

  it("keeps the error from use when the drop fails as well", async () => {
    const name = "nf_test_copy_undroppable";
    try {
      await expect(
        withCopy(options(name), async (url) => {
          // Postgres refuses to drop a template database.
          await withClient(url, (c) =>
            c.query(`ALTER DATABASE "${name}" IS_TEMPLATE true`),
          );
          throw new Error("use failed first");
        }),
      ).rejects.toThrow("use failed first");
    } finally {
      await asAdmin(async (c) => {
        await c
          .query(`ALTER DATABASE "${name}" IS_TEMPLATE false`)
          .catch(() => undefined);
        await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      });
    }
  });

  it("replaces a copy left behind by a killed run", async () => {
    const name = "nf_test_copy_leftover";
    await asAdmin((c) => c.query(`CREATE DATABASE "${name}" TEMPLATE "${TEMPLATE}"`));
    await withClient(urlFor(name), (c) =>
      c.query("CREATE TABLE leftover_marker (id int)"),
    );

    const marker = await withCopy(options(name), (url) =>
      withClient(url, async (c) => {
        const { rows } = await c.query<{ t: string | null }>(
          "SELECT to_regclass('leftover_marker')::text AS t",
        );
        return rows[0]!.t;
      }),
    );
    expect(marker).toBeNull();
    expect(await databaseExists(name)).toBe(false);
  });

  it.each([
    ["public", "public"],
    ["postgres", "postgres"],
    ["an uppercase letter", "nf_Upper"],
    ["an uppercase prefix", "NF_upper"],
    ["a bare prefix", "nf_"],
    ["a missing underscore", "nf"],
    ["an empty name", ""],
    ["a misplaced prefix", "x_nf_a"],
    ["a double quote", 'nf_q"uote'],
    ["a semicolon", "nf_a;select_1"],
    ["a space", "nf_a b"],
    ["a trailing newline", "nf_a\n"],
    ["a hyphen", "nf_a-b"],
    ["a NUL character", "nf_a\0b"],
    ["61 characters after the prefix", `nf_${"a".repeat(61)}`],
  ])(
    "refuses %s without touching any database",
    async (_label, name) => {
      let called = false;
      await expect(
        withCopy(
          { adminUrl: "postgres://nobody@127.0.0.1:1/none", template: "t", name },
          async () => {
            called = true;
          },
        ),
      ).rejects.toThrow(RangeError);
      expect(called).toBe(false);
      expect(await databaseExists("postgres")).toBe(true);
    },
  );

  it("accepts a name of exactly 60 characters after the prefix", async () => {
    const name = `nf_${"a".repeat(59)}_`;
    const inside = await withCopy(options(name), async (url) => ({
      exists: await databaseExists(name),
      rows: await count(url),
    }));
    expect(inside).toEqual({ exists: true, rows: 20_000 });
    expect(await databaseExists(name)).toBe(false);
  });

  it("refuses a bad name before it can create or drop a database", async () => {
    const name = "nf_test_copy_Refused";
    await asAdmin((c) => c.query(`CREATE DATABASE "${name}"`));
    try {
      await expect(withCopy(options(name), async () => 1)).rejects.toThrow(RangeError);
      expect(await databaseExists(name)).toBe(true);
      expect(await databaseExists(name.toLowerCase())).toBe(false);
    } finally {
      await dropDatabase(name);
    }
  });

  it("fails clearly when the template does not exist", async () => {
    const name = "nf_test_copy_no_template";
    await expect(
      withCopy({ ...options(name), template: "nf_test_no_such_template" }, async () => 1),
    ).rejects.toThrow(/does not exist/);
    expect(await databaseExists(name)).toBe(false);
  });
});
