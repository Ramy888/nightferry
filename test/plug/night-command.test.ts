import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readNightArguments } from "../../src/plug/night.ts";
import { FORGETFUL_NIGHT } from "./support.ts";

const NIGHT = fileURLToPath(new URL("../../src/plug/night.ts", import.meta.url));
const USE_THE_COMMAND = "plug-test night: start this with: npm run plug-test\n";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "nightferry-plug-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const good = () => ({
  database: "nf_plug_test_command",
  night: 1,
  batchSize: 10,
  pauseMs: 0,
  folder: join(folder, "state"),
  logFile: join(folder, "night.log"),
});

/** Runs Node with or without a channel to it, and waits until it has ended. */
async function run(args: string[], channel: boolean, use: (child: ChildProcess) => void = () => undefined) {
  const child = spawn(process.execPath, args, {
    cwd: folder,
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
    stdio: ["ignore", "ignore", "pipe", ...(channel ? (["ipc"] as const) : [])],
  });
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  // Not "close" of the child: Node never reports it to a parent that has disconnected.
  const ended = Promise.all([once(child, "exit"), once(child.stderr!, "close")]);
  use(child);
  const [[code]] = await ended;
  return { code, stderr };
}

describe("the program that runs one night", () => {
  it.each([NIGHT, FORGETFUL_NIGHT])("takes nothing from a shell and names the command to use: %s", async (script) => {
    expect(await run([script, JSON.stringify(good())], false)).toEqual({ code: 1, stderr: USE_THE_COMMAND });
    expect(readdirSync(folder)).toEqual([]);
  });

  it("refuses bad arguments from its parent in one line, before it writes anything", async () => {
    const { code, stderr } = await run([NIGHT], true, (child) => child.send({ ...good(), database: "postgres" }));
    expect(code).toBe(1);
    expect(stderr).toMatch(/^plug-test night: refusing to touch database "postgres".*\n$/);
    expect(readdirSync(folder)).toEqual([]);
  });

  it("ends when its parent is gone before it listens", async () => {
    const { code } = await run([NIGHT], true, (child) => child.disconnect());
    expect(code).toBe(1);
    expect(readdirSync(folder)).toEqual([]);
  });

  it("ends when its parent goes while it waits for its arguments", async () => {
    const waiting = `
      import { runNightCommand } from ${JSON.stringify(new URL("../../src/plug/night.ts", import.meta.url).href)};
      const night = runNightCommand();
      process.send("waiting");
      await night;`;
    const { code, stderr } = await run(["--input-type=module", "--eval", waiting], true, (child) =>
      child.once("message", () => child.disconnect()),
    );
    expect({ code, stderr }).toEqual({ code: 1, stderr: "" });
  });
});

describe("the arguments of a night", () => {
  it("are taken as they were sent", () => {
    expect(readNightArguments(good())).toEqual(good());
  });

  it.each([
    ["no object", "nf_plug", /arguments/],
    ["nothing", null, /arguments/],
    ["a missing folder", { folder: undefined }, /folder/],
    ["a relative folder", { folder: "state" }, /folder/],
    ["a relative log file", { logFile: "../night.log" }, /logFile/],
    ["a log file that is no text", { logFile: 1 }, /logFile/],
    ["a night that is text", { night: "1" }, /night/],
    ["a night before the first", { night: 0 }, /night/],
    ["an empty batch", { batchSize: 0 }, /batchSize/],
    ["half a millisecond", { pauseMs: 0.5 }, /pauseMs/],
    ["a negative pause", { pauseMs: -1 }, /pauseMs/],
    ["a database that is no text", { database: 1 }, /database/],
    ["a database that is not the test's own", { database: "nf_plugged" }, /refusing to touch database/],
    ["an argument nobody knows", { url: "postgres://127.0.0.1/postgres" }, /url/],
  ])("are refused with %s", (_what, change, reason) => {
    const message = typeof change === "object" && change !== null ? { ...good(), ...change } : change;
    expect(() => readNightArguments(message)).toThrow(reason);
  });
});
