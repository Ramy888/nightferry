import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureTemplate, OWN_ROOT, templateName } from "../../src/judge/template.ts";
import type { Target } from "../../src/judge/target.ts";
import { fill } from "../../target/seeding.ts";
import { targets } from "../../target/targets.ts";
import { asAdmin } from "../rehearsal/support.ts";
import { adminUrl, databasesNamed, dropDatabases } from "./support.ts";

const PREFIX = "nf_test_judge_limit_";
const certificates = targets.get("certificates")!;

const build = (target: Target, rows: number, limitMs?: number): Promise<string> =>
  ensureTemplate(adminUrl(), OWN_ROOT, target, rows, PREFIX, limitMs);

beforeAll(() => dropDatabases(PREFIX));
afterAll(() => dropDatabases(PREFIX));

describe("the limit on building a template", () => {
  it("stops a seed that takes too long, says so and leaves no database behind", async () => {
    const sleeping: Target = { ...certificates, seed: (url) => fill(url, [["SELECT pg_sleep($1)", 20]]) };
    await expect(build(sleeping, 1000, 2000)).rejects.toThrow(
      /^the template of certificates with 1000 rows was not built, with a limit of 2000 ms per statement: .*statement timeout/,
    );
    expect(await databasesNamed(PREFIX)).toEqual([]);
  });

  it("passes on any other error of a seed as it is", async () => {
    const failure = new Error("no such seed");
    const failing: Target = { ...certificates, seed: () => Promise.reject(failure) };
    await expect(build(failing, 1000)).rejects.toBe(failure);
  });

  it("is in force while the seed runs and gone from the finished template", async () => {
    const settingsOf = async (pattern: string) => {
      const { rows } = await asAdmin((client) =>
        client.query<{ setconfig: string[] }>(
          `SELECT setconfig FROM pg_db_role_setting JOIN pg_database ON pg_database.oid = setdatabase
           WHERE starts_with(datname, $1)`,
          [pattern],
        ),
      );
      return rows.flatMap(({ setconfig }) => setconfig);
    };
    let during: string[] = [];
    const watched: Target = {
      ...certificates,
      seed: async (url, rows) => {
        during = await settingsOf(`${PREFIX}tmp_`);
        await certificates.seed(url, rows);
      },
    };
    const name = await build(watched, 1000);
    expect(during).toEqual(["statement_timeout=600000"]);
    expect(await databasesNamed(name)).toEqual([name]);
    expect(await settingsOf(name)).toEqual([]);
  });

  // With a nested loop the update of this seed compares billions of pairs of rows, which takes minutes.
  it("is enough for certificate-order-id, whose seed joins the rows it has just inserted", async () => {
    const target = targets.get("certificate-order-id")!;
    expect(await build(target, 100_000, 20_000)).toBe(templateName(target, 100_000, PREFIX));
  }, 90_000);
});
