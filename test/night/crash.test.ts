import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteDurableRunStore } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isInterrupted } from "../../src/night/night.ts";

const CHILD = fileURLToPath(new URL("./child.ts", import.meta.url));
const ROUNDS_CHILD = fileURLToPath(new URL("./rounds-child.ts", import.meta.url));
const KILL_IN = "unit-1/rehearse";

interface Child {
  process: ChildProcess;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

describe("a night killed in the middle of a stage", () => {
  let dir: string;
  const running: ChildProcess[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightferry-crash-"));
    writeFileSync(join(dir, "hang"), "the tool hangs in the stage under test while this file exists");
  });
  afterEach(() => {
    for (const child of running) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  function start(maxAttempts?: number, script = CHILD): Child {
    const args = [script, dir, KILL_IN, ...(maxAttempts ? [String(maxAttempts)] : [])];
    const process = spawn(globalThis.process.execPath, args, { stdio: ["ignore", "inherit", "inherit"] });
    running.push(process);
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      process.once("error", reject);
      process.once("exit", (code, signal) => resolve({ code, signal }));
    });
    return { process, exit };
  }

  /** Waits for the tool's marker file, never for a number of milliseconds; fails if the child dies first. */
  async function killWhenInTheMiddle(child: Child, where = KILL_IN): Promise<void> {
    const marker = join(dir, "marker");
    let ended: string | undefined;
    void child.exit.then(({ code, signal }) => {
      ended = `code ${code}, signal ${signal}`;
    });
    while (!existsSync(marker)) {
      if (ended) throw new Error(`the child ended (${ended}) before it reached the middle of ${where}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    child.process.kill("SIGKILL");
    expect((await child.exit).signal).toBe("SIGKILL");
    rmSync(marker);
  }

  const effects = () => readFileSync(join(dir, "effects.txt"), "utf8").split("\n").filter(Boolean);
  const log = () => readFileSync(join(dir, "night.log"), "utf8");

  async function runsIn(stage: string) {
    const store = await SqliteDurableRunStore.open(join(dir, "runs.sqlite"));
    try {
      const [unit, name] = stage.split("/");
      return (await store.list())
        .filter((run) => run.metadata?.["unit"] === unit && run.metadata?.["stage"] === name)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    } finally {
      store.close();
    }
  }

  it("runs finished stages exactly once, runs the killed stage again under a new run id, and keeps the log", async () => {
    await killWhenInTheMiddle(start());

    const logBeforeRestart = log();
    expect(logBeforeRestart).toContain("Planner     unit-1: done: done/unit-1.plan exists");
    expect(logBeforeRestart).toContain("Planner     unit-1: handed to Rehearser");
    expect(logBeforeRestart).toMatch(/Rehearser {3}unit-1: attempt 1 handed to the agent \(run \S+\)/);
    expect(effects()).toEqual(["unit-1/plan", "unit-1/rehearse"]);
    const [killed] = await runsIn(KILL_IN);
    expect(killed!.status).toBe("running");

    rmSync(join(dir, "hang"));
    const second = start();
    expect(await second.exit).toEqual({ code: 0, signal: null });

    expect(JSON.parse(readFileSync(join(dir, "results.json"), "utf8"))).toEqual([
      { unit: "unit-1", state: "done" },
      { unit: "unit-2", state: "done" },
    ]);
    expect(effects()).toEqual([
      "unit-1/plan",
      "unit-1/rehearse",
      "unit-1/rehearse",
      "unit-1/rewrite",
      "unit-2/plan",
      "unit-2/rehearse",
      "unit-2/rewrite",
    ]);

    const runs = await runsIn(KILL_IN);
    expect(runs).toHaveLength(2);
    expect(runs[0]!.id).toBe(killed!.id);
    expect(runs[1]!.id).not.toBe(killed!.id);
    expect(isInterrupted(runs[0]!)).toBe(true);
    expect(runs[1]!.status).toBe("succeeded");
    for (const finished of ["unit-1/plan", "unit-2/plan", "unit-2/rehearse"]) {
      expect(await runsIn(finished)).toHaveLength(1);
    }

    const logAfter = log();
    expect(logAfter.startsWith(logBeforeRestart)).toBe(true);
    expect(logAfter).toMatch(/Recovery {4}unit-1: rehearse: run \S+ was cut off by a kill/);
    expect(logAfter.match(/Rehearser {3}unit-1: attempt 1 handed to the agent/g)).toHaveLength(2);
    expect(logAfter.trimEnd().split("\n").at(-1)).toMatch(/Supervisor {2}night over: 2 done, 0 waiting, 0 parked$/);
  });

  it("does not count killed runs against the attempt limit, however often the night is restarted", async () => {
    await killWhenInTheMiddle(start(2));
    await killWhenInTheMiddle(start(2));
    rmSync(join(dir, "hang"));

    expect(await start(2).exit).toEqual({ code: 0, signal: null });

    expect(JSON.parse(readFileSync(join(dir, "results.json"), "utf8"))).toEqual([
      { unit: "unit-1", state: "done" },
      { unit: "unit-2", state: "done" },
    ]);
    const runs = await runsIn(KILL_IN);
    expect(runs.map((run) => (isInterrupted(run) ? "interrupted" : run.status))).toEqual([
      "interrupted",
      "interrupted",
      "succeeded",
    ]);
    expect(new Set(runs.map((run) => run.id)).size).toBe(3);
    expect(effects().filter((effect) => effect === KILL_IN)).toHaveLength(3);
  });

  it("decides again the same way when it is killed between a send-back and the first run of the next round", async () => {
    await killWhenInTheMiddle(start(undefined, ROUNDS_CHILD), "the check of round 2");

    const sentBack = (text: string) =>
      text.split("\n").filter((line) => line.includes("unit-1: sent back from Rehearser to Rewriter"));
    const before = sentBack(log());
    expect(before).toHaveLength(1);
    expect(before[0]).toContain("round 2: the rehearsal found a lock");
    expect(effects()).toEqual(["unit-1/plan", "unit-1/rewrite", "unit-1/rehearse"]);
    expect((await runsIn("unit-1/rewrite")).map((run) => run.metadata?.["round"])).toEqual([1]);

    rmSync(join(dir, "hang"));
    expect(await start(undefined, ROUNDS_CHILD).exit).toEqual({ code: 0, signal: null });

    expect(JSON.parse(readFileSync(join(dir, "results.json"), "utf8"))).toEqual([
      { unit: "unit-1", state: "done" },
      { unit: "unit-2", state: "done" },
    ]);
    const after = sentBack(log());
    expect(after.map((line) => line.replace(/^\S+/, ""))).toEqual([before[0], before[0]].map((line) => line!.replace(/^\S+/, "")));
    expect(effects()).toEqual([
      "unit-1/plan",
      "unit-1/rewrite",
      "unit-1/rehearse",
      "unit-1/rewrite",
      "unit-1/rehearse",
      "unit-2/plan",
      "unit-2/rewrite",
      "unit-2/rehearse",
      "unit-2/rewrite",
      "unit-2/rehearse",
    ]);
    expect((await runsIn("unit-1/rewrite")).map((run) => run.metadata?.["round"])).toEqual([1, 2]);
    expect((await runsIn("unit-1/rehearse")).map((run) => run.metadata?.["round"])).toEqual([1, 2]);
  });
});
