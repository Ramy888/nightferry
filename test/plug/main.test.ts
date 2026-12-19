import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, type CommandSettings } from "../../src/plug/main.ts";
import { adminUrl, asAdmin, databaseExists, dropDatabase } from "../rehearsal/support.ts";
import { FORGETFUL_NIGHT, plugTest } from "./support.ts";

const DATABASE = "nf_plug_test_main";
const TIMEOUT_MS = 90_000;
const few = ["--database", DATABASE, "--rows", "1000"];
let folder: string;

beforeEach(async () => {
  // Node 22 warns on stderr that its SQLite is experimental.
  vi.stubEnv("NODE_NO_WARNINGS", "1");
  folder = mkdtempSync(join(tmpdir(), "nightferry-plug-"));
  await dropDatabase(DATABASE);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});
afterAll(() => dropDatabase(DATABASE));

async function inProcess(args: string[], settings: CommandSettings = {}) {
  const printed: string[] = [];
  const errors: string[] = [];
  const code = await main(args, { NIGHTFERRY_DATABASE_URL: adminUrl() }, {
    folder,
    print: (line) => printed.push(line),
    printError: (line) => errors.push(line),
    ...settings,
  });
  return { code, printed: printed.join("\n"), errors };
}

describe("plug-test", () => {
  it("proves that the night survives kill -9, logs it all and drops its database", async () => {
    const { code, stdout, stderr } = await plugTest(folder, few);

    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(stdout).toMatch(/kill -9 \d+: batch 34 was in the middle of its UPDATE, not committed \(SIGKILL\)/);
    expect(stdout).toContain("Postgres has 33 committed batches, up to id 330, ");
    expect(stdout).toContain(" and 0 rows of any batch after that");
    expect(stdout).toContain("was cut off by a kill");
    expect(stdout).toContain("ok    batches before the kill: 33");
    expect(stdout).toContain("ok    resumed at: batch 34");
    expect(stdout).toContain("ok    rows written by the backfill: 750 of the 750");
    expect(stdout).toContain("ok    rows written more than once: 0 ");
    expect(stdout).toContain("the work survived kill -9");
    expect(stdout).not.toContain("FAIL");

    const logs = readdirSync(join(folder, "runs", "plug")).filter((file) => file.endsWith(".log"));
    expect(logs).toHaveLength(1);
    const log = readFileSync(join(folder, "runs", "plug", logs[0]!), "utf8");
    expect(log).toMatch(/Backfiller {2}batch 34: ids 331 to 340, \d+ rows filled/);
    expect(log).toContain("the work survived kill -9");
    expect(readdirSync(join(folder, "runs", "plug", "state"))).toEqual([]);
    expect(await databaseExists(DATABASE)).toBe(false);
  }, TIMEOUT_MS);

  it("fails the proof when the backfill forgets its progress", async () => {
    const { code, printed } = await inProcess([...few, "--keep"], { nightScript: FORGETFUL_NIGHT });
    expect(code).toBe(1);
    expect(printed).toContain("FAIL  resumed at: batch 1 instead of batch 34");
    expect(printed).toContain("NOT proved: resumed at");
    expect(await databaseExists(DATABASE)).toBe(true);
  }, TIMEOUT_MS);

  it("names the folder of a kept night after Postgres's number for the database, and removes it with the database", async () => {
    const kept = async () => {
      await inProcess([...few, "--keep"], { nightScript: FORGETFUL_NIGHT });
      const { rows } = await asAdmin((admin) =>
        admin.query<{ oid: number }>("SELECT oid FROM pg_database WHERE datname = $1", [DATABASE]),
      );
      expect(readdirSync(join(folder, "state"))).toEqual([String(rows[0]!.oid)]);
      return rows[0]!.oid;
    };
    expect(await kept()).not.toBe(await kept());
  }, TIMEOUT_MS);

  it("fails the proof when forgotten rows are written again", async () => {
    vi.stubEnv("FORGETFUL_REWRITES", "1");
    const { code, printed } = await inProcess(few, { nightScript: FORGETFUL_NIGHT });
    expect(code).toBe(1);
    expect(printed).toMatch(/FAIL {2}rows written more than once: [1-9]\d* /);
    expect(printed).toContain("NOT proved: resumed at; rows written more than once");
  }, TIMEOUT_MS);

  it("continues by hand after each of two kills and then gives the proof", async () => {
    const args = ["--database", DATABASE, "--by-hand", "--pause", "50"];
    const killAfterThreeBatches = () => {
      let killed = false;
      return (stdout: string) => {
        const pid = /from another terminal: {2}kill -9 (\d+)/.exec(stdout)?.[1];
        if (killed || pid === undefined || (stdout.match(/ batch \d+: ids /g) ?? []).length < 3) return;
        killed = true;
        process.kill(Number(pid), "SIGKILL");
      };
    };
    for (const more of [["--rows", "1000"], []]) {
      const cut = await plugTest(folder, [...args, ...more], { onOutput: killAfterThreeBatches() });
      expect(cut.code).toBe(1);
      expect(cut.stdout).toContain("run the same command again to continue");
      expect(cut.stdout).not.toContain("Proof");
    }

    const { code, stdout } = await plugTest(folder, args);
    expect(stdout).toContain("ok    nights cut off by kill -9: 2");
    expect(stdout).toMatch(/ok {4}resumed at: batch \d+, batch \d+\n/);
    expect(stdout).toContain("the work survived kill -9");
    expect(code).toBe(0);
    expect(await databaseExists(DATABASE)).toBe(false);
  }, TIMEOUT_MS);

  it("continues a night killed at once, refuses another number of rows for it, and starts over with --reset", async () => {
    const killAtOnce = (line: string) => {
      const pid = /terminal: {2}kill -9 (\d+)/.exec(line)?.[1];
      if (pid !== undefined) process.kill(Number(pid), "SIGKILL");
    };
    const byHand = async (...more: string[]) => {
      const printed: string[] = [];
      const print = (line: string) => {
        printed.push(line);
        killAtOnce(line);
      };
      const { code, errors } = await inProcess(["--database", DATABASE, "--by-hand", ...more], { print });
      expect(code).toBe(1);
      return { printed: printed.join("\n"), errors };
    };
    expect((await byHand("--rows", "200")).printed).toContain("Postgres has no batch yet");
    expect((await byHand()).printed).toContain("continuing the night");
    expect((await byHand("--rows", "300")).errors).toEqual([expect.stringContaining("has 200 rows; leave out --rows")]);
    expect((await byHand("--rows", "300", "--reset")).printed).toContain(`seeding ${DATABASE} with 300 rows`);
  }, TIMEOUT_MS);

  it("says in one line how to start Postgres when none answers, without showing the password", async () => {
    const url = `postgres://postgres:${randomUUID()}@127.0.0.1:1/postgres`;
    const { code, stdout, stderr } = await plugTest(folder, [], { url });
    expect({ code, stdout }).toEqual({ code: 1, stdout: "" });
    expect(stderr).toBe("plug-test: no Postgres answers at 127.0.0.1:1; start one with: docker compose up -d --wait\n");
  });

  it.each([
    [["--database", "postgres"], /refusing to touch database "postgres"/],
    [["--database", "nf_plugged"], /refusing to touch database/],
    [["--rows", "1e5"], /--rows must be a whole number from 100/],
    [["--rows", "5"], /--rows must be a whole number from 100/],
    [["--rowz", "5"], /--rowz/],
  ])("refuses %j", async (args, reason) => {
    const { code, errors } = await inProcess(args);
    expect(code).toBe(1);
    expect(errors).toEqual([expect.stringMatching(reason)]);
  });

  it("refuses a database that another plug-test is using", async () => {
    await asAdmin(async (admin) => {
      await admin.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [DATABASE]);
      const { code, errors } = await inProcess(few);
      expect(code).toBe(1);
      expect(errors).toEqual([`plug-test: another plug-test is using ${DATABASE}`]);
    });
  });

  it("starts no night once it was told to stop, and cleans up", async () => {
    const { code, errors } = await inProcess(few, { signal: AbortSignal.abort(new Error("stopped by SIGINT")) });
    expect(code).toBe(1);
    expect(errors).toEqual(["plug-test: stopped by SIGINT"]);
    expect(await databaseExists(DATABASE)).toBe(false);
  });
});
