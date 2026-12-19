import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitWork, findCommit, openWorktree } from "../../src/crew/repo.ts";
import { processStart, runTirion, tirionFiles, waitForOrphan } from "../../src/crew/tirion.ts";
import type { OrphanOptions, TirionOptions } from "../../src/crew/tirion.ts";
import { cleanUp, isAlive, makeFakeTirion, makeFixture, sessionId, spawnSleeper, tempDir, tick, track, waitForFile } from "./support.ts";
import type { FakeTirion, TirionStep } from "./support.ts";

const PARENT = fileURLToPath(new URL("./parent.ts", import.meta.url));

afterEach(cleanUp);

function rig(extra: Partial<TirionOptions> = {}) {
  const dir = tempDir();
  const fake = makeFakeTirion(dir);
  const worktree = join(dir, "work");
  mkdirSync(worktree);
  const waits: number[] = [];
  const options: TirionOptions = {
    worktree,
    dir: join(dir, "tirion-files"),
    sessionId: sessionId(),
    prompt: "Rewrite the migration.",
    timeoutSeconds: 600,
    maxModelRequests: 40,
    command: fake.command,
    env: fake.env,
    resumeWaitMs: 5,
    sleep: async (ms) => {
      waits.push(ms);
    },
    ...extra,
  };
  return { fake, worktree, waits, options, files: tirionFiles(options.dir, options.sessionId) };
}

const drop: TirionStep = { do: "drop" };

describe("runTirion", () => {
  it("runs Tirion headless in the worktree and returns its own summary", async () => {
    const times = [1000, 4500];
    const r = rig({ now: () => times.shift() ?? 0 });
    r.fake.script([{ file: "migration.sql", text: "Rewrote the migration." }]);
    const result = await runTirion(r.options);
    expect(result).toEqual({ outcome: "completed", summary: "Rewrote the migration.", sessionId: r.options.sessionId, seconds: 3.5 });
    const [call] = r.fake.calls();
    expect(call?.args).toEqual([
      "--prompt", `@${r.files.prompt}`,
      "--session-id", r.options.sessionId,
      "--resume-existing",
      "--prompt-permission-mode", "fail-on-ask",
      "--access", "workspace",
      "--timeout", "600",
      "--max-model-requests", "40",
      "--result-file", r.files.result,
    ]);
    expect(call?.cwd).toBe(r.worktree);
    expect(call?.profile).toBe("profile-under-test");
    expect(call?.prompt).toBe("Rewrite the migration.");
    expect(readFileSync(join(r.worktree, "migration.sql"), "utf8")).toBe(`work of ${r.options.sessionId}`);
    expect(existsSync(r.files.pid)).toBe(false);
  });

  it("passes the hooks file and the hosts it may reach, and only when it is given them", async () => {
    const r = rig({ hooksConfig: "/outside/hooks.json", allowNetwork: ["registry.npmjs.org", "github.com"] });
    await runTirion(r.options);
    const [call] = r.fake.calls();
    expect(call?.args.slice(-3)).toEqual(["--hooks-config", "@/outside/hooks.json", "--allow-network=registry.npmjs.org,github.com"]);
    expect(call?.args.slice(0, -3)).toContain("--result-file");
  });

  it("adds nothing for an empty host list, and one flag for a hooks file alone", async () => {
    const none = rig({ allowNetwork: [] });
    await runTirion(none.options);
    expect(none.fake.calls()[0]?.args.at(-1)).toBe(none.files.result);
    const hooks = rig({ hooksConfig: "/outside/hooks.json" });
    await runTirion(hooks.options);
    expect(hooks.fake.calls()[0]?.args.slice(-2)).toEqual(["--hooks-config", "@/outside/hooks.json"]);
  });

  it.each([["a,b"], [""], ["host name"], ["--x"], ["a=b"]])("refuses the host %j before starting anything", async (host) => {
    const r = rig({ allowNetwork: [host] });
    await expect(runTirion(r.options)).rejects.toThrow(RangeError);
    expect(r.fake.calls()).toHaveLength(0);
  });

  it("keeps Tirion's output in a log file, outside the worktree", async () => {
    const r = rig();
    r.fake.script([drop, drop, { do: "silent", code: 1 }]);
    await runTirion({ ...r.options, resumes: 2 });
    expect(readFileSync(r.files.log, "utf8").match(/provider stream failed/g)).toHaveLength(2);
    expect(r.files.log.startsWith(r.worktree)).toBe(false);
  });

  it("returns an empty summary when Tirion left none", async () => {
    const r = rig();
    r.fake.script([{ text: null }]);
    expect(await runTirion(r.options)).toMatchObject({ outcome: "completed", summary: "" });
  });

  it("is a failure when Tirion reports one, whatever else it printed", async () => {
    const r = rig();
    r.fake.script([{ status: "failed", text: "The tests do not pass.", code: 1 }]);
    expect(await runTirion(r.options)).toMatchObject({ outcome: "failed", summary: "The tests do not pass." });
  });

  it("says why when a failed Tirion left no summary", async () => {
    const r = rig();
    r.fake.script([{ status: "failed", text: null, code: 1 }]);
    const result = await runTirion(r.options);
    expect(result.outcome).toBe("failed");
    expect(result.summary).toContain("failed");
  });

  it("is a failure when the result says completed but the exit code does not", async () => {
    const r = rig();
    r.fake.script([{ text: "done", code: 2 }]);
    expect(await runTirion(r.options)).toMatchObject({ outcome: "failed", summary: "done" });
  });

  it("is a failure, not a pass, when there is no result file, even on exit 0", async () => {
    const r = rig();
    r.fake.script([{ do: "silent" }]);
    const result = await runTirion(r.options);
    expect(result.outcome).toBe("failed");
    expect(result.summary).toContain("no readable result file");
  });

  it("is a failure when the result file cannot be read", async () => {
    const r = rig();
    r.fake.script([{ do: "garbage" }]);
    expect((await runTirion(r.options)).outcome).toBe("failed");
  });

  it("is a failure when the result file has no status", async () => {
    const r = rig();
    r.fake.script([{ do: "silent" }]);
    mkdirSync(r.options.dir, { recursive: true });
    writeFileSync(r.files.result, JSON.stringify({ final_text: "no status here" }));
    expect((await runTirion(r.options)).outcome).toBe("failed");
  });

  it("never mistakes a result file from an earlier run for this one's", async () => {
    const r = rig();
    mkdirSync(r.options.dir, { recursive: true });
    writeFileSync(r.files.result, JSON.stringify({ outcome: { status: "completed" }, final_text: "from the last run" }));
    r.fake.script([{ do: "silent" }]);
    const result = await runTirion(r.options);
    expect(result.outcome).toBe("failed");
    expect(result.summary).not.toContain("from the last run");
    expect(r.fake.calls()[0]?.resultExisted).toBe(false);
  });

  it("reports a timeout that Tirion itself reports", async () => {
    const r = rig();
    r.fake.script([{ status: "timed_out", text: null, code: 1 }]);
    expect(await runTirion(r.options)).toMatchObject({ outcome: "timeout", summary: "timed_out" });
  });

  it("stops a Tirion that outlives its time, and reports a timeout", async () => {
    const r = rig({ killAfterMs: 500 });
    r.fake.script([{ do: "forever" }]);
    const result = await runTirion(r.options);
    expect(result.outcome).toBe("timeout");
    expect(existsSync(r.files.pid)).toBe(false);
  });

  it("resumes the session when the provider connection drops, waiting twice as long each time", async () => {
    const r = rig();
    r.fake.script([drop, drop, { file: "migration.sql" }]);
    const result = await runTirion(r.options);
    expect(result.outcome).toBe("completed");
    const calls = r.fake.calls();
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((call) => call.args.join(" "))).size).toBe(1);
    expect(calls[2]?.args).toContain("--resume-existing");
    expect(r.waits).toEqual([5, 10]);
  });

  it("gives up after five resumes", async () => {
    const r = rig();
    r.fake.script(Array.from({ length: 8 }, () => drop));
    const result = await runTirion(r.options);
    expect(result.outcome).toBe("failed");
    expect(result.summary).toContain("provider stream failed");
    expect(r.fake.calls()).toHaveLength(6);
    expect(r.waits).toEqual([5, 10, 20, 40, 80]);
  });

  it("does not resume a failure that is not a dropped connection", async () => {
    const r = rig();
    r.fake.script([{ do: "silent", code: 1 }]);
    expect((await runTirion(r.options)).outcome).toBe("failed");
    expect(r.fake.calls()).toHaveLength(1);
    expect(r.waits).toEqual([]);
  });

  it("only looks at what the latest attempt printed when deciding to resume", async () => {
    const r = rig();
    r.fake.script([drop, { status: "failed", text: null, code: 1 }, { file: "never.txt" }]);
    expect((await runTirion(r.options)).outcome).toBe("failed");
    expect(r.fake.calls()).toHaveLength(2);
    expect(existsSync(join(r.worktree, "never.txt"))).toBe(false);
  });

  it("rejects when the command cannot start", async () => {
    const r = rig({ command: join(tempDir(), "missing") });
    await expect(runTirion(r.options)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to start beside a Tirion that an earlier process left running", async () => {
    const r = rig();
    const sleeper = spawnSleeper();
    mkdirSync(r.options.dir, { recursive: true });
    writeFileSync(r.files.pid, JSON.stringify({ pid: sleeper.pid, startedAt: await processStart(sleeper.pid) }));
    await expect(runTirion(r.options)).rejects.toThrow(/still running/);
    expect(r.fake.calls()).toHaveLength(0);
  });

  it("refuses to start beside a Tirion that was killed before its pid file was written", async () => {
    const r = rig();
    const sleeper = spawnSleeper(["--prompt", `@${r.files.prompt}`, "--session-id", r.options.sessionId]);
    expect(existsSync(r.files.pid)).toBe(false);
    await expect(runTirion(r.options)).rejects.toThrow(/still running/);
    expect(r.fake.calls()).toHaveLength(0);
    expect(isAlive(sleeper.pid)).toBe(true);
  });

  it("starts beside programs that only look like this session", async () => {
    const r = rig();
    const others = [spawnSleeper(["--session-id", `${r.options.sessionId}-2`]), spawnSleeper(["echo", r.options.sessionId])];
    expect((await runTirion(r.options)).outcome).toBe("completed");
    for (const other of others) expect(isAlive(other.pid)).toBe(true);
  });

  it("starts anyway when the recorded pid now belongs to another program", async () => {
    const r = rig();
    const stranger = spawnSleeper();
    mkdirSync(r.options.dir, { recursive: true });
    writeFileSync(r.files.pid, JSON.stringify({ pid: stranger.pid, startedAt: "2001-01-01T00:00:00.000Z" }));
    expect((await runTirion(r.options)).outcome).toBe("completed");
    expect(isAlive(stranger.pid)).toBe(true);
  });

  it("refuses settings that cannot work, before starting anything", async () => {
    const r = rig();
    await expect(runTirion({ ...r.options, sessionId: "../escape" })).rejects.toThrow(/session id/);
    await expect(runTirion({ ...r.options, timeoutSeconds: 0 })).rejects.toThrow(RangeError);
    await expect(runTirion({ ...r.options, maxModelRequests: 0 })).rejects.toThrow(RangeError);
    expect(r.fake.calls()).toHaveLength(0);
  });
});

describe("processStart", () => {
  it("tells when a running process started, and nothing about one that is gone", async () => {
    const started = await processStart(process.pid);
    expect(started).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(await processStart(process.pid)).toBe(started);
    const child = spawn(process.execPath, ["-e", ""]);
    const ended = new Promise((resolve) => child.once("close", resolve));
    await ended;
    expect(await processStart(child.pid as number)).toBeUndefined();
    expect(await processStart(0)).toBeUndefined();
    expect(await processStart(1)).toBeUndefined();
  });
});

describe("waitForOrphan", () => {
  let ID = "";
  beforeEach(() => {
    ID = sessionId("orphan");
  });
  const record = async (dir: string, pid: number, startedAt?: string) => {
    writeFileSync(tirionFiles(dir, ID).pid, JSON.stringify({ pid, startedAt: startedAt ?? (await processStart(pid)) }));
    return dir;
  };
  const wait = (dir: string, options: Partial<OrphanOptions> = {}) =>
    waitForOrphan(dir, ID, { timeoutMs: 1000, pollMs: 10, ...options });

  it("finds nothing to wait for without a pid file, or with one that cannot be read", async () => {
    const dir = tempDir();
    const file = tirionFiles(dir, ID).pid;
    expect(await wait(dir)).toBe("none");
    for (const text of ["", "not json", "null", "[1]", JSON.stringify({ pid: "7", startedAt: "x" }), JSON.stringify({ pid: 7 })]) {
      writeFileSync(file, text);
      expect(await wait(dir)).toBe("none");
    }
  });

  it("finds nothing to wait for when the recorded process has ended", async () => {
    const sleeper = spawnSleeper();
    const dir = await record(tempDir(), sleeper.pid);
    process.kill(-sleeper.pid, "SIGKILL");
    await sleeper.exited;
    expect(await wait(dir)).toBe("none");
  });

  it("waits until the process ends", async () => {
    const sleeper = spawnSleeper();
    const dir = await record(tempDir(), sleeper.pid);
    let polls = 0;
    const state = await wait(dir, {
      timeoutMs: 60_000,
      pollMs: 10,
      sleep: async () => {
        polls += 1;
        if (polls === 3) process.kill(-sleeper.pid, "SIGKILL");
        await tick();
      },
    });
    expect(state).toBe("ended");
    expect(polls).toBeGreaterThanOrEqual(3);
  });

  it("ends the process group when it outlasts the timeout", async () => {
    const sleeper = spawnSleeper();
    const dir = await record(tempDir(), sleeper.pid);
    let clock = 0;
    const state = await wait(dir, {
      timeoutMs: 3000,
      pollMs: 1000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        await tick();
      },
    });
    expect(state).toBe("timeout");
    expect(await sleeper.exited).toBe("SIGKILL");
  });

  it("leaves alone a process that only has the pid, because it started at another time", async () => {
    const stranger = spawnSleeper();
    const dir = await record(tempDir(), stranger.pid, "2001-01-01T00:00:00.000Z");
    expect(await wait(dir, { timeoutMs: 0 })).toBe("none");
    expect(isAlive(stranger.pid)).toBe(true);
  });

  it("finds a Tirion by its own session id when no pid file was ever written", async () => {
    const sleeper = spawnSleeper(["--prompt", "@x.md", "--session-id", ID, "--resume-existing"]);
    const dir = tempDir();
    let polls = 0;
    const state = await wait(dir, {
      timeoutMs: 60_000,
      sleep: async () => {
        polls += 1;
        if (polls === 2) process.kill(-sleeper.pid, "SIGKILL");
        await tick();
      },
    });
    expect(state).toBe("ended");
    expect(polls).toBeGreaterThanOrEqual(2);
  });

  it("ends the process group of a Tirion found by its session id when it outlasts the timeout", async () => {
    const sleeper = spawnSleeper(["--session-id", ID]);
    let clock = 0;
    const state = await wait(tempDir(), {
      timeoutMs: 3000,
      pollMs: 1000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        await tick();
      },
    });
    expect(state).toBe("timeout");
    expect(await sleeper.exited).toBe("SIGKILL");
  });

  it("does not take another session whose id merely starts the same, or a program that only mentions the id", async () => {
    const decoys = [
      spawnSleeper(["--session-id", `${ID}-2`]),
      spawnSleeper(["--session-id", ID.slice(0, -1)]),
      spawnSleeper(["--session-id", `${ID}.log`]),
      spawnSleeper(["--session-id"]),
      spawnSleeper([ID]),
      spawnSleeper(["tail", "-f", `${ID}.log`]),
      spawnSleeper(["--resume", ID, "--session-id-file", ID]),
    ];
    expect(await wait(tempDir(), { timeoutMs: 0 })).toBe("none");
    for (const decoy of decoys) expect(isAlive(decoy.pid)).toBe(true);
  });

  it("refuses settings that cannot work", async () => {
    const dir = tempDir();
    await expect(wait(dir, { pollMs: 0 })).rejects.toThrow(RangeError);
    await expect(wait(dir, { timeoutMs: -1 })).rejects.toThrow(RangeError);
    await expect(waitForOrphan(dir, "../escape", { timeoutMs: 1000, pollMs: 10 })).rejects.toThrow(/session id/);
  });
});

/** Starts a process that runs a hanging fake Tirion detached, then kills that process, leaving the fake behind. */
async function leaveFakeBehind(fake: FakeTirion, worktree: string, tirionDir: string, id: string) {
  const files = tirionFiles(tirionDir, id);
  let ended: string | undefined;
  const parent = spawn(process.execPath, [PARENT, fake.command, worktree, tirionDir, id], {
    env: { ...process.env, ...fake.env },
    stdio: "ignore",
  });
  track(parent);
  const parentExit = new Promise<NodeJS.Signals | null>((resolve, reject) => {
    parent.once("error", reject);
    parent.once("exit", (code, signal) => {
      ended = `exit code ${code}, signal ${signal}`;
      resolve(signal);
    });
  });
  const abandon = () => (ended ? `the first process ended early (${ended})` : undefined);
  await waitForFile(fake.started, abandon);
  await waitForFile(files.pid, abandon);

  parent.kill("SIGKILL");
  expect(await parentExit).toBe("SIGKILL");
  const { pid } = JSON.parse(readFileSync(files.pid, "utf8")) as { pid: number };
  expect(isAlive(pid)).toBe(true);
  return { files, pid };
}

describe("a Tirion left behind by a killed process", () => {
  it("ends by itself once its folder is removed", async () => {
    const dir = tempDir();
    const fake = makeFakeTirion(dir);
    fake.script([{ do: "hang" }]);
    const worktree = join(dir, "work");
    mkdirSync(worktree);
    const { pid } = await leaveFakeBehind(fake, worktree, join(dir, "tirion-files"), sessionId());
    try {
      rmSync(dir, { recursive: true, force: true });
      for (let waited = 0; isAlive(pid) && waited < 5000; waited += 20) await tick(20);
      expect(isAlive(pid)).toBe(false);
    } finally {
      for (const target of [-pid, pid]) {
        try {
          process.kill(target, "SIGKILL");
        } catch {
          // already ended
        }
      }
    }
  });

  it("keeps working, is waited for by the next process, and its work is committed once", async () => {
    const fx = makeFixture();
    const worktree = await openWorktree({ repo: fx.repo, root: fx.root, unit: "demo", base: "main", env: fx.env });
    const fake = makeFakeTirion(fx.dir);
    fake.script([{ do: "hang", file: "migration.sql", text: "Rewrote the migration." }]);
    const tirionDir = join(fx.dir, "tirion-files");
    const id = sessionId();
    const { files, pid } = await leaveFakeBehind(fake, worktree, tirionDir, id);
    expect(existsSync(join(worktree, "migration.sql"))).toBe(false);

    let released = false;
    const state = await waitForOrphan(tirionDir, id, {
      timeoutMs: 60_000,
      pollMs: 10,
      sleep: async () => {
        if (!released) {
          released = true;
          writeFileSync(fake.release, "");
        }
        await tick();
      },
    });
    expect(state).toBe("ended");
    expect(isAlive(pid)).toBe(false);

    expect(readFileSync(join(worktree, "migration.sql"), "utf8")).toBe(`work of ${id}`);
    expect(JSON.parse(readFileSync(files.result, "utf8")).outcome.status).toBe("completed");

    const commit = { worktree, unit: "demo", round: 1, message: "Rewrite the migration", env: fx.env };
    const sha = await commitWork(commit);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(await commitWork(commit)).toBeUndefined();
    expect(await findCommit({ repo: fx.repo, unit: "demo", round: 1, env: fx.env })).toBe(sha);
    expect(fx.git(fx.repo, "rev-list", "--count", "main..night/demo").trim()).toBe("1");
  });
});
