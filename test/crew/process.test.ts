import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunTimeout, killGroup, run, withRetry } from "../../src/crew/process.ts";
import type { Attempt } from "../../src/crew/process.ts";
import { cleanUp, isAlive, tempDir, tick } from "./support.ts";
import { timeOutOnce } from "./time-out.ts";

afterEach(cleanUp);

const node = (script: string, options: { input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; cwd?: string } = {}, ...args: string[]) =>
  run(process.execPath, ["-e", script, ...args], {
    cwd: options.cwd ?? tempDir(),
    timeoutMs: options.timeoutMs ?? 20_000,
    env: options.env,
    input: options.input,
  });

describe("run", () => {
  it("returns the exit code and what the program printed", async () => {
    const result = await node("console.log('out'); console.error('err')");
    expect(result).toEqual({ code: 0, stdout: "out\n", stderr: "err\n" });
  });

  it("returns a non-zero exit as a result instead of throwing", async () => {
    const result = await node("console.error('nope'); process.exit(3)");
    expect(result).toEqual({ code: 3, stdout: "", stderr: "nope\n" });
  });

  it("reports a program ended by a signal as 128 plus the signal number", async () => {
    expect((await node("process.kill(process.pid, 'SIGKILL')")).code).toBe(137);
  });

  it("feeds the input to the program", async () => {
    const result = await node("process.stdin.pipe(process.stdout)", { input: "hello" });
    expect(result.stdout).toBe("hello");
  });

  it("does not hang or throw when the program never reads its input", async () => {
    const result = await node("process.exit(0)", { input: "x".repeat(1_000_000) });
    expect(result.code).toBe(0);
  });

  it("runs in the given folder with the given variables added to its environment", async () => {
    const cwd = tempDir();
    const result = await node("console.log(process.cwd(), process.env.NF_TEST, process.env.PATH !== undefined)", { cwd, env: { NF_TEST: "yes" } });
    expect(result.stdout.trim()).toBe(`${cwd} yes true`);
  });

  it("rejects when the program cannot start", async () => {
    await expect(run(join(tempDir(), "missing"), [], { cwd: tempDir(), timeoutMs: 1000 })).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a timeout that is not positive before starting anything", async () => {
    await expect(run(process.execPath, ["-e", ""], { cwd: tempDir(), timeoutMs: 0 })).rejects.toThrow(RangeError);
  });

  it("rejects on timeout and kills the whole process group, children included", async () => {
    const dir = tempDir();
    const pidFile = join(dir, "grandchild.pid");
    const script = [
      "const { spawn } = require('node:child_process');",
      "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "require('node:fs').writeFileSync(process.argv[1], String(grandchild.pid));",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    await expect(
      timeOutOnce(pidFile, 1500, () => node(script, { timeoutMs: 1500, cwd: dir }, pidFile)),
    ).rejects.toBeInstanceOf(RunTimeout);
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    while (isAlive(grandchild)) await tick();
    expect(isAlive(grandchild)).toBe(false);
  });
});

describe("killGroup", () => {
  it("refuses pids that would signal more than one program's group", () => {
    for (const pid of [0, 1, -5, 1.5, Number.NaN]) expect(() => killGroup(pid)).toThrow(RangeError);
  });

  it("ends a process group and ignores one that is already gone", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    const pid = child.pid as number;
    const ended = new Promise((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
    killGroup(pid);
    expect(await ended).toBe("SIGKILL");
    expect(() => killGroup(pid)).not.toThrow();
  });
});

describe("withRetry", () => {
  const options = (retryable: (attempt: Attempt<number>) => boolean, waits: number[], tries = 4) => ({
    tries,
    waitMs: 10,
    retryable,
    sleep: async (ms: number) => {
      waits.push(ms);
    },
  });

  it("returns the first value without waiting when it is not retryable", async () => {
    const waits: number[] = [];
    expect(await withRetry(async () => 1, options(() => false, waits))).toBe(1);
    expect(waits).toEqual([]);
  });

  it("waits twice as long before each new attempt", async () => {
    const waits: number[] = [];
    let calls = 0;
    const value = await withRetry(async () => (calls += 1), options((attempt) => attempt.ok && attempt.value < 4, waits));
    expect(value).toBe(4);
    expect(waits).toEqual([10, 20, 40]);
  });

  it("returns the last value when the tries run out", async () => {
    const waits: number[] = [];
    let calls = 0;
    const value = await withRetry(async () => (calls += 1), options(() => true, waits, 3));
    expect(value).toBe(3);
    expect(waits).toEqual([10, 20]);
  });

  it("retries a thrown error when told to, and rethrows it when the tries run out", async () => {
    const waits: number[] = [];
    let calls = 0;
    const failing = async (): Promise<number> => {
      calls += 1;
      throw new Error(`broke ${calls}`);
    };
    await expect(withRetry(failing, options((attempt) => !attempt.ok, waits, 3))).rejects.toThrow("broke 3");
    expect(waits).toEqual([10, 20]);
  });

  it("rethrows at once an error that is not retryable", async () => {
    const waits: number[] = [];
    await expect(withRetry(async () => Promise.reject(new Error("fatal")), options(() => false, waits))).rejects.toThrow("fatal");
    expect(waits).toEqual([]);
  });

  it("rejects settings that make no sense", async () => {
    const waits: number[] = [];
    await expect(withRetry(async () => 1, { ...options(() => false, waits), tries: 0 })).rejects.toThrow(RangeError);
    await expect(withRetry(async () => 1, { ...options(() => false, waits), waitMs: -1 })).rejects.toThrow(RangeError);
  });

  it("really sleeps when no sleep is given", async () => {
    let calls = 0;
    const value = await withRetry(async () => (calls += 1), { tries: 2, waitMs: 1, retryable: (attempt) => attempt.ok && attempt.value < 2 });
    expect(value).toBe(2);
  });
});
