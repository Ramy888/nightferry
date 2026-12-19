import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { main, readArguments } from "../../src/crew/main.ts";
import { preflight } from "../../src/crew/preflight.ts";
import type { PreflightOptions } from "../../src/crew/preflight.ts";
import { run } from "../../src/crew/process.ts";
import { targets } from "../../target/targets.ts";
import { adminUrl } from "../rehearsal/support.ts";
import { openNightRig, ORIGINAL, SAFE } from "./night-rig.ts";
import { cleanUp, makeFakeGh, makeFakeTirion, tempDir } from "./support.ts";

afterEach(cleanUp);

describe("readArguments", () => {
  const read = (...args: string[]) => readArguments(args, targets);

  it("reads a whole command, and knows what to do without the rest", () => {
    expect(read("--night", "d21", "--targets", "certificates,event-outbox", "--merge", "--base", "main", "--rows", "5000")).toEqual({
      night: "d21", targets: ["certificates", "event-outbox"], merge: true, base: "main", rows: 5000,
    });
    expect(read("--night", "d21", "--targets", "certificates")).toEqual({ night: "d21", targets: ["certificates"], merge: false, base: "origin/main" });
  });

  it.each([
    [/--night/, ["--targets", "certificates"]],
    [/--night/, ["--night", "../x", "--targets", "certificates"]],
    [/--night/, ["--night", "a".repeat(13), "--targets", "certificates"]],
    [/--targets/, ["--night", "d21"]],
    [/no target named ghost; there is certificates, event-outbox/, ["--night", "d21", "--targets", "certificates,ghost"]],
    [/--rows/, ["--night", "d21", "--targets", "certificates", "--rows", "10"]],
  ])("refuses with %s", (reason, args) => expect(() => read(...args)).toThrow(reason));
});

describe("main", () => {
  it("says what is wrong with the command, and fails", async () => {
    const errors: string[] = [];
    expect(await main(["--night", "D 21"], {}, { printError: (line) => errors.push(line) })).toBe(1);
    expect(errors).toEqual([expect.stringContaining("--night must be")]);
  });

  it("is what the npm script runs, and fails as a process too", async () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const { code, stderr } = await run("npm", ["run", "night", "--", "--night", "NOT/A/NIGHT"], { cwd: root, timeoutMs: 20_000 });
    expect(code).toBe(1);
    expect(stderr).toContain("night: --night must be");
  });

  it("starts nothing when a first check fails", async () => {
    const rig = openNightRig();
    expect(await rig.run([], { check: async () => false })).toBe(1);
    expect(rig.git("branch", "--list", "night/*")).toBe("");
  });

  it("ends after the current stage when it is told to stop, and goes on the next time", async () => {
    const rig = openNightRig(SAFE + ORIGINAL);
    const stop = new AbortController();
    const echo = (line: string) => {
      if (line.includes("attempt 1 handed")) stop.abort();
    };
    expect(await rig.run([], { signal: stop.signal, echo })).toBe(1);
    expect(rig.log()).toContain("1 not finished (stopped)");
    expect(rig.probes()).toEqual([]);
    expect(await rig.run()).toBe(0);
    expect(rig.log()).toContain("already done: plan by scripted-model");
  });
});

describe("preflight", () => {
  const answer = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

  function rig(change: Partial<PreflightOptions> = {}) {
    const dir = tempDir();
    const gh = makeFakeGh(dir);
    const tirion = makeFakeTirion(dir);
    const lines: string[] = [];
    const options: PreflightOptions = {
      repo: dir,
      env: { NIGHTFERRY_DATABASE_URL: adminUrl(), NIGHTFERRY_TEST_DATABASE_URL: adminUrl(), NVIDIA_API_KEY: "k" },
      childEnv: tirion.env,
      projectKey: "acme_app",
      log: (_role, line) => lines.push(line),
      gh: { gh: gh.command, env: gh.env, sleep: async () => {} },
      tirion: { command: tirion.command },
      fetch: answer({ projectStatus: { status: "OK" } }),
      ...change,
    };
    return { options, lines };
  }

  it("logs one line for each check when all is well", async () => {
    const { options, lines } = rig();
    expect(await preflight(options)).toBe(true);
    expect(lines.map((line) => line.split(":")[0])).toEqual(
      ["Node", "Postgres", "tirion", "gh", "gh login", "model key", "quality gate", "Tirion's provider"].map((what) => `check ${what}`),
    );
  });

  const env = () => ({ NIGHTFERRY_DATABASE_URL: adminUrl(), NIGHTFERRY_TEST_DATABASE_URL: adminUrl(), NVIDIA_API_KEY: "k" });
  const DEAD = "postgres://postgres@127.0.0.1:1/postgres";

  it.each<[string, () => Partial<PreflightOptions>, RegExp]>([
    ["an old Node", () => ({ nodeVersion: "22.17.1" }), /check Node failed.*22\.18/],
    ["no database url", () => ({ env: {} }), /NIGHTFERRY_DATABASE_URL is not set/],
    ["no database url for the tests", () => ({ env: { NIGHTFERRY_DATABASE_URL: adminUrl() } }), /NIGHTFERRY_TEST_DATABASE_URL is not set/],
    ["a Postgres that is not there", () => ({ env: { ...env(), NIGHTFERRY_DATABASE_URL: DEAD } }), /check Postgres failed/],
    ["no tirion", () => ({ tirion: { command: "/nowhere/tirion" } }), /check tirion failed/],
    ["a tirion that does not work", () => ({ tirion: { command: "/usr/bin/false" } }), /check tirion failed.*exit 1/],
    ["no model key", () => ({ env: { ...env(), NVIDIA_API_KEY: "" } }), /NVIDIA_API_KEY is not set/],
    ["a gate that cannot be read", () => ({ fetch: answer({}, 404) }), /HTTP 404 for acme_app/],
    ["a gate without a status", () => ({ fetch: answer({}) }), /no gate status/],
  ])("stops at %s", async (_what, change, reason) => {
    const { options, lines } = rig(change());
    expect(await preflight(options)).toBe(false);
    expect(lines.at(-1)).toMatch(reason);
    expect(lines.filter((line) => line.includes("failed"))).toHaveLength(1);
  });

  it("stops when gh is not logged in", async () => {
    const { options, lines } = rig();
    const gh = makeFakeGh(tempDir(), { garbage: true });
    expect(await preflight({ ...options, gh: { gh: gh.command, env: gh.env, tries: 1 } })).toBe(false);
    expect(lines.at(-1)).toMatch(/check gh login failed/);
  });

  it("asks for the gate again while SonarQube cannot be reached", async () => {
    let asked = 0;
    const fetch = async () => {
      asked += 1;
      if (asked === 1) throw new TypeError("fetch failed");
      return answer({ projectStatus: { status: "OK" } }, asked === 2 ? 503 : 200)();
    };
    expect(await preflight(rig({ fetch }).options)).toBe(true);
    expect(asked).toBe(3);
  });
});
