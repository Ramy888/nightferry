import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { judgeMigration, type JudgeOptions, type JudgeResult } from "../../src/judge/judge.ts";
import { endMigration, MIGRATION_SESSION, outlasts } from "../../src/judge/limit.ts";
import { errorCode } from "../../src/rehearsal/db.ts";
import { targets } from "../../target/targets.ts";
import { asAdmin, sleep } from "../rehearsal/support.ts";
import { adminUrl, databasesNamed, dropDatabases, fixture, removeFixture, rewrite, UPSTREAM } from "./support.ts";

const PREFIX = "nf_test_judge_end_";
const LIMIT_MS = 3000;
const OVERLAP_MS = 301;
/** How long the watcher of the locks sleeps, which it does all through the migration. */
const WATCH_MS = 20;

// The pause lies between two queries, so most sessions are ended while idle and the pool replaces them.
const ENDLESS = `import type { Knex } from "knex";

export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  await knex.raw("ALTER TABLE certificates ADD COLUMN delivered text");
  let left = 1;
  while (left > 0) {
    await knex.raw("UPDATE certificates SET delivered = 'yes' WHERE delivered IS NULL");
    await new Promise((resolve) => setTimeout(resolve, 100));
    left = (await knex.raw("SELECT count(*)::int AS n FROM certificates WHERE delivered IS NULL")).rows[0].n;
  }
}

export async function down(): Promise<void> {}
`;

async function judge(name: string, files: Record<string, string>, extra: Partial<JudgeOptions>): Promise<JudgeResult> {
  const { root, sha } = fixture(name, files);
  try {
    return await judgeMigration({
      target: targets.get("certificates")!,
      root,
      sha,
      adminUrl: adminUrl(),
      rows: 1000,
      baselineMs: 200,
      overlapMs: OVERLAP_MS,
      prefix: PREFIX,
      ...extra,
    });
  } finally {
    removeFixture(name);
  }
}

async function migrationSessions(): Promise<number> {
  const { rowCount } = await asAdmin((client) =>
    client.query("SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND starts_with(datname, $2)", [MIGRATION_SESSION, PREFIX]),
  );
  return rowCount!;
}

beforeAll(() => dropDatabases(PREFIX));
afterAll(() => dropDatabases(PREFIX));

describe("the limit on one run of the migrations", () => {
  it("stops a migration that never ends while the app writes, and judges that it hurts after one run", async () => {
    let during = 0;
    let afterwards: number | undefined;
    const result = await judge("limit-endless", { [UPSTREAM]: ENDLESS }, {
      runs: 3,
      migrationLimitMs: LIMIT_MS,
      sleep: async (ms) => {
        if (ms === WATCH_MS && during === 0) during = await migrationSessions();
        // The copy is still there while both releases write, so a session that was left would be seen.
        if (ms === OVERLAP_MS) afterwards = await migrationSessions();
        await sleep(ms);
      },
    });
    expect(result.verdict).toBe("hurts");
    expect(result.reasons[0]).toBe("the migration failed: it was still running after 3 s while the app kept writing, and was stopped");
    expect(result.runs).toHaveLength(1);
    expect(during).toBeGreaterThan(0);
    expect(afterwards).toBe(0);
    expect(result.quietSchema!.certificates!.columns).toHaveProperty("delivered");
    expect(await databasesNamed(`${PREFIX}run_`)).toEqual([]);
    expect(await databasesNamed(`${PREFIX}quiet_`)).toEqual([]);
  }, 60_000);

  it("changes nothing for a migration that finishes within it", async () => {
    const original = await judge("limit-original", {}, { runs: 1 });
    const result = await judge("limit-rewrite", rewrite(), { runs: 2, original, migrationLimitMs: 20_000 });
    expect(result.reasons).toEqual([]);
    expect(result.verdict).toBe("safe");
    expect(result.runs.map(({ outcome }) => outcome)).toEqual([{ status: "completed" }, { status: "completed" }]);
  }, 60_000);

  it("does not take a migration that fails for one that is still running", async () => {
    expect(await outlasts(Promise.reject(new Error("failed")), 10_000)).toBe(false);
  });

  it("does not take a Postgres that is gone for a stopped migration", async () => {
    const stopping = endMigration("postgres://postgres@127.0.0.1:1/gone", Promise.resolve(), sleep);
    const error = await stopping.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/^the migration was over its limit and could not be stopped: /);
    expect(errorCode(error)).toBeUndefined();
  });
});
