import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanUp, isAlive, makeFakeTirion, sessionId, tempDir, tick, waitForFile } from "./support.ts";

const ARGS = ["--prompt", "@x.md", "--session-id", "s", "--result-file", "r.json"];

function startFake(command: string, env: NodeJS.ProcessEnv, cwd: string): number {
  const child = spawn(command, ARGS, { cwd, env: { ...process.env, ...env }, detached: true, stdio: "ignore" });
  child.unref();
  return child.pid as number;
}

const stop = (pid: number) => {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // already ended
  }
};

describe("sessionId", () => {
  it("is different every time", () => {
    expect(new Set([sessionId(), sessionId(), sessionId("other")]).size).toBe(3);
  });
});

describe("cleanUp", () => {
  it("stops a fake Tirion that no test spawned itself, and only that", async () => {
    const dir = tempDir();
    const fake = makeFakeTirion(dir);
    fake.script([{ do: "forever" }]);
    writeFileSync(join(dir, "x.md"), "prompt");
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    bystander.unref();
    const pid = startFake(fake.command, fake.env, dir);
    try {
      writeFileSync(makeFakeTirion(tempDir()).pid, String(bystander.pid));
      const giveUp = Date.now() + 5000;
      await waitForFile(fake.started, () => (Date.now() > giveUp ? "the fake never started" : undefined));
      expect(isAlive(pid)).toBe(true);
      cleanUp();
      for (let waited = 0; isAlive(pid) && waited < 5000; waited += 20) await tick(20);
      expect(isAlive(pid)).toBe(false);
      expect(isAlive(bystander.pid as number)).toBe(true);
      expect(existsSync(dir)).toBe(false);
    } finally {
      stop(pid);
      stop(bystander.pid as number);
    }
  });

  it("copes with a fake that never started", () => {
    makeFakeTirion(tempDir());
    expect(() => cleanUp()).not.toThrow();
  });

  it("ignores a pid file that holds no pid", () => {
    const fake = makeFakeTirion(tempDir());
    writeFileSync(fake.pid, "not a pid");
    expect(() => cleanUp()).not.toThrow();
  });
});
