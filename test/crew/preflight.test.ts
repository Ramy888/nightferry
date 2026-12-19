import { mkdirSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo, Server } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { preflight } from "../../src/crew/preflight.ts";
import type { PreflightOptions } from "../../src/crew/preflight.ts";
import { cleanUp, makeFakeGh, makeFakeTirion, tempDir } from "./support.ts";
import type { TirionStep } from "./support.ts";

const servers: Server[] = [];

afterEach(() => {
  cleanUp();
  for (const server of servers.splice(0)) server.close();
});

function message(type: string, body: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeInt32BE(body.length + 4);
  return Buffer.concat([Buffer.from(type), length, body]);
}

const READY = message("Z", Buffer.from("I"));
const WELCOME = Buffer.concat([message("R", Buffer.alloc(4)), READY]);
const VERSION = Buffer.concat([
  // One text column (type 25, any length), then one row that holds "17".
  message("T", Buffer.concat([Buffer.from([0, 1]), Buffer.from("server_version\0"), Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 25, 255, 255, 255, 255, 255, 255, 0, 0])])),
  message("D", Buffer.from([0, 1, 0, 0, 0, 2, 0x31, 0x37])),
  message("C", Buffer.from("SHOW\0")),
  READY,
]);

/** Answers a login and one query like Postgres, so that these tests need no database. */
async function fakePostgres(): Promise<string> {
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write(WELCOME);
      socket.on("data", (chunk) => (chunk.toString("latin1").startsWith("Q") ? socket.write(VERSION) : socket.end()));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `postgres://postgres@127.0.0.1:${(server.address() as AddressInfo).port}/postgres`;
}

async function rig(steps: TirionStep[], change: Partial<PreflightOptions> = {}) {
  const dir = tempDir();
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const gh = makeFakeGh(dir);
  const tirion = makeFakeTirion(dir);
  tirion.script(steps);
  const url = await fakePostgres();
  const lines: string[] = [];
  const waits: number[] = [];
  const options: PreflightOptions = {
    repo,
    env: { NIGHTFERRY_DATABASE_URL: url, NIGHTFERRY_TEST_DATABASE_URL: url, NVIDIA_API_KEY: "k" },
    childEnv: tirion.env,
    projectKey: "acme_app",
    log: (_role, line) => lines.push(line),
    gh: { gh: gh.command, env: gh.env, tries: 1 },
    tirion: {
      command: tirion.command,
      allowNetwork: ["db.example"],
      resumeWaitMs: 5,
      sleep: async (ms) => void waits.push(ms),
    },
    fetch: async () => new Response(JSON.stringify({ projectStatus: { status: "OK" } })),
    ...change,
  };
  return { options, lines, waits, tirion, left: () => readdirSync(join(repo, ".nightferry")) };
}

const NO_PROVIDER: TirionStep = { do: "silent", code: 1, stderr: "error: no provider is configured\nset one first\n" };

describe("the first check of Tirion's provider", () => {
  it("passes when the run ended well, whatever the model said, and leaves nothing behind", async () => {
    const r = await rig([{ text: "Hello!" }]);
    expect(await preflight(r.options)).toBe(true);
    expect(r.lines.at(-1)).toMatch(/^check Tirion's provider: answered in \d+ s$/);
    expect(r.tirion.calls()).toHaveLength(1);
    expect(r.left()).toEqual([]);
  });

  it("starts Tirion like a rewrite, in a folder of its own below .nightferry", async () => {
    const r = await rig([]);
    await preflight(r.options);
    const [call] = r.tirion.calls();
    expect(call?.cwd.startsWith(join(r.options.repo, ".nightferry", "tirion-check-"))).toBe(true);
    expect(call?.profile).toBe("profile-under-test");
    expect(call?.args).toContain("--allow-network=db.example");
    expect(call?.args.join(" ")).toContain("--prompt-permission-mode fail-on-ask --access workspace");
  });

  it("stops the night without a provider, and says in one line what Tirion said and what to set", async () => {
    const r = await rig([NO_PROVIDER]);
    expect(await preflight(r.options)).toBe(false);
    const line = r.lines.at(-1);
    expect(line).toMatch(/^check Tirion's provider failed, so nothing is started: .*no provider is configured set one first/);
    expect(line).toContain("Tirion's settings or with TIRION_BUILD_PROVIDER_PROFILE and TIRION_BUILD_BASE_MODEL");
    expect(line).not.toContain("\n");
    expect(r.tirion.calls()).toHaveLength(1);
    expect(r.waits).toEqual([]);
    expect(r.left()).toEqual([]);
  });

  it("stops a Tirion that hangs, tries once more, and then gives up", async () => {
    const r = await rig([{ do: "forever" }, { do: "forever" }]);
    r.options.tirion = { ...r.options.tirion, killAfterMs: 1500 };
    expect(await preflight(r.options)).toBe(false);
    expect(r.lines.at(-1)).toMatch(/check Tirion's provider failed.*still running when it was stopped.*TIRION_BUILD_PROVIDER_PROFILE/);
    expect(r.waits).toEqual([5]);
    expect(r.left()).toEqual([]);
  });

  it("passes when a dropped connection works the second time, in a new session", async () => {
    const r = await rig([{ do: "drop" }]);
    expect(await preflight(r.options)).toBe(true);
    const sessions = r.tirion.calls().map(({ args }) => args[args.indexOf("--session-id") + 1]);
    expect(new Set(sessions).size).toBe(2);
    expect(r.waits).toEqual([5]);
  });

  it("gives up when the connection drops twice", async () => {
    const r = await rig([{ do: "drop" }, { do: "drop" }]);
    expect(await preflight(r.options)).toBe(false);
    expect(r.lines.at(-1)).toContain("provider stream failed");
    expect(r.tirion.calls()).toHaveLength(2);
  });

  it("asks Tirion nothing when a cheap check failed", async () => {
    const r = await rig([], { fetch: async () => new Response("{}") });
    expect(await preflight(r.options)).toBe(false);
    expect(r.lines.at(-1)).toContain("check quality gate failed");
    expect(r.tirion.calls()).toEqual([]);
  });
});
