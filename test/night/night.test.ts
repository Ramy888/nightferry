import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DurableRunRecord } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openNightLog } from "../../src/night/log.ts";
import { isInterrupted, runNight } from "../../src/night/night.ts";
import type { Check, NightOptions, Stage } from "../../src/night/night.ts";
import { openRig, roundStages, unit } from "./support.ts";
import type { Rig, Verdict } from "./support.ts";

const PLAN = 0;
const REHEARSE = 1;

describe("runNight", () => {
  let dir: string;
  let rig: Rig;
  let logPath: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "nightferry-night-"));
    rig = await openRig(dir);
    logPath = join(dir, "night.log");
  });
  afterEach(() => {
    rig.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function night(extra: Partial<NightOptions> = {}) {
    return runNight({
      units: [unit("unit-1"), unit("unit-2")],
      stages: rig.stages,
      controller: rig.controller,
      store: rig.store,
      log: openNightLog(logPath),
      recoverStaleAfterMs: 200,
      ...extra,
    });
  }

  /** `[role, message]` of every log line. */
  function events(): Array<[string, string]> {
    if (!existsSync(logPath)) return [];
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const match = /^\S+ {2}(.{11}) (.*)$/.exec(line);
        return [match![1]!.trim(), match![2]!];
      });
  }
  const messages = () => events().map(([, message]) => message);

  async function runsOf(unitId: string, stage: string): Promise<DurableRunRecord[]> {
    const all = await rig.store.list();
    return all
      .filter((run) => run.metadata?.["unit"] === unitId && run.metadata?.["stage"] === stage)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  const only = (index: number, patch: Partial<Stage>): Stage[] => [{ ...rig.stages[index]!, ...patch }];

  describe("a whole night", () => {
    it("takes each unit through every stage in order, one durable run per stage, and says so", async () => {
      const results = await night();

      expect(results).toEqual([
        { unit: "unit-1", state: "done" },
        { unit: "unit-2", state: "done" },
      ]);
      expect(rig.effects()).toEqual([
        "unit-1/plan",
        "unit-1/rehearse",
        "unit-1/rewrite",
        "unit-2/plan",
        "unit-2/rehearse",
        "unit-2/rewrite",
      ]);

      const runs = await rig.store.list();
      expect(runs).toHaveLength(6);
      expect(runs.every((run) => run.status === "succeeded")).toBe(true);
      expect(runs.map((run) => run.metadata?.["attempt"])).toEqual([1, 1, 1, 1, 1, 1]);
      expect(new Set(runs.map((run) => `${run.metadata?.["unit"]}/${run.metadata?.["stage"]}`)).size).toBe(6);
      expect(new Set(runs.map((run) => run.agent.name))).toEqual(new Set(["Planner", "Rehearser", "Rewriter"]));
    });

    it("logs the handoff between stages in plain words, and the final tally", async () => {
      await night();

      const log = events();
      expect(log).toContainEqual(["Planner", "unit-1: handed to Rehearser"]);
      expect(log).toContainEqual(["Rehearser", "unit-1: handed to Rewriter"]);
      expect(log).toContainEqual(["Planner", "unit-2: handed to Rehearser"]);
      expect(log.filter(([, message]) => message.endsWith("handed to Rehearser"))).toHaveLength(2);
      expect(log).toContainEqual(["Rewriter", expect.stringMatching(/^unit-1: done: done\/unit-1\.rewrite exists$/)]);
      expect(log.at(-1)).toEqual(["Supervisor", "night over: 2 done, 0 waiting, 0 parked"]);
    });
  });

  describe("refusing bad input before anything runs", () => {
    it.each([
      ["a bad id", [unit("Unit_1")], /a-z, 0-9/],
      ["an empty id", [unit("")], /a-z, 0-9/],
      ["a duplicate id", [unit("a"), unit("a")], /duplicate unit id "a"/],
    ])("%s", async (_name, units, pattern) => {
      await expect(night({ units })).rejects.toThrow(pattern);
      expect(await rig.store.list()).toHaveLength(0);
      expect(events()).toEqual([]);
      expect(rig.effects()).toEqual([]);
    });

    it("refuses duplicate stage names and a nonsensical attempt limit", async () => {
      await expect(night({ stages: [rig.stages[0]!, rig.stages[0]!] })).rejects.toThrow(/duplicate stage name/);
      await expect(night({ maxAttempts: 0 })).rejects.toThrow(/maxAttempts/);
      expect(await rig.store.list()).toHaveLength(0);
    });
  });

  describe("check comes first", () => {
    it("skips a stage whose evidence is already there, logging the evidence and submitting no run", async () => {
      writeFileSync(join(dir, "done", "unit-1.plan"), "1");

      const results = await night({ units: [unit("unit-1")] });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
      expect(await runsOf("unit-1", "plan")).toHaveLength(0);
      expect(rig.effects()).toEqual(["unit-1/rehearse", "unit-1/rewrite"]);
      expect(events()).toContainEqual(["Planner", "unit-1: already done: done/unit-1.plan exists"]);
    });

    it("stops a unit at a stage that waits for a human and moves on to the next unit", async () => {
      const stages = [
        rig.stages[PLAN]!,
        {
          ...rig.stages[REHEARSE]!,
          check: async (u) =>
            u.id === "unit-1"
              ? { state: "waiting" as const, reason: "needs a signed destructive step" }
              : rig.stages[REHEARSE]!.check(u, 1),
        },
        rig.stages[2]!,
      ] satisfies Stage[];

      const results = await night({ stages });

      expect(results).toEqual([
        { unit: "unit-1", state: "waiting", stage: "rehearse", reason: "needs a signed destructive step" },
        { unit: "unit-2", state: "done" },
      ]);
      expect(await runsOf("unit-1", "rehearse")).toHaveLength(0);
      expect(rig.effects()).toEqual(["unit-1/plan", "unit-2/plan", "unit-2/rehearse", "unit-2/rewrite"]);
      expect(messages()).toContain("unit-1: waiting at rehearse: needs a signed destructive step");
      expect(events().at(-1)).toEqual(["Supervisor", "night over: 1 done, 1 waiting, 0 parked"]);
    });
  });

  describe("only check marks a stage done", () => {
    it("treats a succeeded run with no evidence as a failed attempt, recovers, checks again, then runs again", async () => {
      rig.script["unit-1/plan"] = ["idle"];
      const calls: string[] = [];
      const stages = only(PLAN, {
        check: async (u) => {
          calls.push("check");
          return rig.stages[PLAN]!.check(u, 1);
        },
        recover: async () => {
          calls.push("recover");
        },
      });

      const results = await night({ units: [unit("unit-1")], stages });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
      expect(calls).toEqual(["check", "check", "recover", "check", "check"]);
      const runs = await runsOf("unit-1", "plan");
      expect(runs.map((run) => [run.status, run.metadata?.["attempt"]])).toEqual([
        ["succeeded", 1],
        ["succeeded", 2],
      ]);
      expect(messages()).toContain("unit-1: attempt 1 failed: agent claimed success without evidence");
      expect(rig.effects()).toEqual(["unit-1/plan"]);
    });

    it("logs a failed run with its reason, runs recover, checks again and hands it out under a new run", async () => {
      rig.script["unit-1/plan"] = ["crash"];
      const calls: string[] = [];
      const stages = only(PLAN, {
        check: async (u) => {
          calls.push("check");
          return rig.stages[PLAN]!.check(u, 1);
        },
        recover: async () => {
          calls.push("recover");
        },
      });

      const results = await night({ units: [unit("unit-1")], stages });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
      expect(calls).toEqual(["check", "recover", "check", "check"]);
      const [first, second] = await runsOf("unit-1", "plan");
      expect(first!.status).toBe("failed");
      expect(second!.status).toBe("succeeded");
      expect(first!.id).not.toBe(second!.id);
      expect(messages().find((m) => m.startsWith("unit-1: attempt 1 failed:"))).toContain("model unavailable");
    });

    it("accepts the stage as done when the interrupted work finished by itself during recover", async () => {
      rig.script["unit-1/plan"] = ["crash"];
      const stages = only(PLAN, {
        recover: async () => {
          writeFileSync(join(dir, "done", "unit-1.plan"), "1");
        },
      });

      const results = await night({ units: [unit("unit-1")], stages });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
      expect(await runsOf("unit-1", "plan")).toHaveLength(1);
      expect(rig.effects()).toEqual([]);
      expect(messages()).toContain("unit-1: done: done/unit-1.plan exists");
    });

    it("stops the unit when the check after a run says a human has to act", async () => {
      const stages = only(PLAN, {
        check: async (u) =>
          existsSync(join(dir, "done", `${u.id}.plan`))
            ? { state: "waiting", reason: "needs a signature" }
            : { state: "open" },
      });

      const results = await night({ units: [unit("unit-1")], stages });

      expect(results).toEqual([{ unit: "unit-1", state: "waiting", stage: "plan", reason: "needs a signature" }]);
    });
  });

  describe("parking", () => {
    it("parks a unit after maxAttempts with the last reason and goes on with the night", async () => {
      rig.script["unit-1/plan"] = ["crash", "crash", "crash"];

      const results = await night();

      expect(results[0]).toMatchObject({ unit: "unit-1", state: "parked", stage: "plan" });
      expect(results[0]!.reason).toContain("model unavailable");
      expect(results[1]).toEqual({ unit: "unit-2", state: "done" });
      expect(await runsOf("unit-1", "plan")).toHaveLength(3);
      expect(await runsOf("unit-1", "rehearse")).toHaveLength(0);
      expect(messages().some((m) => m.startsWith("unit-1: parked at plan: ") && m.includes("model unavailable"))).toBe(true);
      expect(events().at(-1)).toEqual(["Supervisor", "night over: 1 done, 0 waiting, 1 parked"]);
    });

    it("honours a custom maxAttempts", async () => {
      rig.script["unit-1/plan"] = ["idle", "idle", "idle"];

      const results = await night({ units: [unit("unit-1")], maxAttempts: 2 });

      expect(results).toEqual([
        { unit: "unit-1", state: "parked", stage: "plan", reason: "agent claimed success without evidence" },
      ]);
      expect(await runsOf("unit-1", "plan")).toHaveLength(2);
    });

    it("does not reset the limit on a restart: attempts are counted from the store", async () => {
      rig.script["unit-1/plan"] = ["crash", "crash"];
      const first = await night({ units: [unit("unit-1")], maxAttempts: 2 });
      expect(first[0]!.state).toBe("parked");
      expect(await runsOf("unit-1", "plan")).toHaveLength(2);

      const again = await night({ units: [unit("unit-1")], maxAttempts: 2 });
      expect(again).toEqual(first);
      expect(await runsOf("unit-1", "plan")).toHaveLength(2);

      const raised = await night({ units: [unit("unit-1")], maxAttempts: 3 });
      expect(raised).toEqual([{ unit: "unit-1", state: "done" }]);
      const runs = await runsOf("unit-1", "plan");
      expect(runs.map((run) => run.metadata?.["attempt"])).toEqual([1, 2, 3]);
    });

    it("parks a stage that is already out of attempts only if the evidence is still missing", async () => {
      rig.script["unit-1/plan"] = ["crash", "crash"];
      await night({ units: [unit("unit-1")], maxAttempts: 2 });
      writeFileSync(join(dir, "done", "unit-1.plan"), "1");

      const results = await night({ units: [unit("unit-1")], maxAttempts: 2 });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
    });
  });

  describe("a stage or check that throws is a failed attempt, never the end of the night", () => {
    it("parks a unit whose check always throws, and finishes the others", async () => {
      const recovers: string[] = [];
      const stages = [
        {
          ...rig.stages[PLAN]!,
          check: async (u) => {
            if (u.id === "unit-1") throw new Error("git is unreachable");
            return rig.stages[PLAN]!.check(u, 1);
          },
          recover: async (u) => {
            recovers.push(u.id);
          },
        },
        rig.stages[REHEARSE]!,
        rig.stages[2]!,
      ] satisfies Stage[];

      const results = await night({ stages });

      expect(results).toEqual([
        { unit: "unit-1", state: "parked", stage: "plan", reason: "check failed: git is unreachable" },
        { unit: "unit-2", state: "done" },
      ]);
      expect(recovers).toEqual(["unit-1", "unit-1"]);
      expect(await runsOf("unit-1", "plan")).toHaveLength(0);
    });

    it("counts a check that throws after a successful run, then recovers from it", async () => {
      let calls = 0;
      const stages = only(PLAN, {
        check: async (u) => {
          calls += 1;
          if (calls === 2) throw new Error("flaky read");
          return rig.stages[PLAN]!.check(u, 1);
        },
      });

      const results = await night({ units: [unit("unit-1")], stages });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
      expect(messages()).toContain("unit-1: attempt 1 failed: check failed: flaky read");
      expect(await runsOf("unit-1", "plan")).toHaveLength(1);
    });

    it("counts an agent() that throws and an input() that rejects", async () => {
      let agentCalls = 0;
      let inputCalls = 0;
      const stages = only(PLAN, {
        agent: (u) => {
          agentCalls += 1;
          if (agentCalls === 1) throw new Error("bad spec");
          return rig.stages[PLAN]!.agent(u, 1);
        },
        input: async (u) => {
          inputCalls += 1;
          if (inputCalls === 2) throw new Error("brief missing");
          return rig.stages[PLAN]!.input(u, 1);
        },
      });

      const results = await night({ units: [unit("unit-1")], stages });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
      expect(messages()).toContain("unit-1: attempt 1 failed: could not hand out the stage: bad spec");
      expect(messages()).toContain("unit-1: attempt 2 failed: could not hand out the stage: brief missing");
      expect(await runsOf("unit-1", "plan")).toHaveLength(1);
    });

    it("counts a recover that throws", async () => {
      rig.script["unit-1/plan"] = ["crash"];
      let recovers = 0;
      const stages = only(PLAN, {
        recover: async () => {
          recovers += 1;
          if (recovers === 1) throw new Error("child still alive");
        },
      });

      const results = await night({ units: [unit("unit-1")], stages });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
      expect(recovers).toBe(2);
      expect(messages()).toContain("unit-1: attempt 2 failed: recover failed: child still alive");
    });

    it("parks when recover keeps throwing", async () => {
      rig.script["unit-1/plan"] = ["crash"];
      const stages = only(PLAN, {
        recover: async () => {
          throw new Error("still broken");
        },
      });

      const results = await night({ units: [unit("unit-1")], stages });

      expect(results).toEqual([
        { unit: "unit-1", state: "parked", stage: "plan", reason: "recover failed: still broken" },
      ]);
    });

    it("describes a thrown non-error", async () => {
      const stages = only(PLAN, {
        check: async () => {
          throw "plain string";
        },
      });

      const results = await night({ units: [unit("unit-1")], stages, maxAttempts: 1 });

      expect(results[0]!.reason).toBe("check failed: plain string");
    });
  });

  describe("settling what a killed process left behind", () => {
    const staleRun = (stage: string, status: "queued" | "running") =>
      rig.store.create({
        agent: rig.stages[PLAN]!.agent(unit("unit-1"), 1),
        input: { input: `unit-1 ${stage}` },
        status,
        metadata: { unit: "unit-1", stage, attempt: 1 },
      });

    it("drains a queued run before submitting anything, so a stage never has two live runs", async () => {
      await staleRun("plan", "queued");

      const results = await night({ units: [unit("unit-1")] });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
      expect(await runsOf("unit-1", "plan")).toHaveLength(1);
      const log = messages();
      const settled = log.findIndex((m) => m.includes("unfinished run(s)"));
      const firstHandOut = log.findIndex((m) => m.includes("handed to the agent"));
      expect(settled).toBe(0);
      expect(firstHandOut).toBeGreaterThan(settled);
      expect(events()[0]![0]).toBe("Recovery");
      expect(await rig.store.list("queued")).toHaveLength(0);
      expect(await rig.store.list("running")).toHaveLength(0);
    });

    it("waits no longer than recoverStaleAfterMs for a run that is still running, then recovers it", async () => {
      await staleRun("plan", "running");
      const waits: number[] = [];

      const results = await night({
        units: [unit("unit-1")],
        recoverStaleAfterMs: 150,
        sleep: async (ms) => {
          waits.push(ms);
          await new Promise((resolve) => setTimeout(resolve, ms));
        },
      });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
      expect(waits.length).toBeGreaterThan(0);
      expect(Math.max(...waits)).toBeLessThanOrEqual(150);
      expect(await rig.store.list("running")).toHaveLength(0);
      expect(messages().some((m) => /^unit-1: plan: run \S+ left by an earlier process ended /.test(m))).toBe(true);
    });

    it("refuses to start a second run beside one it cannot settle", async () => {
      await staleRun("plan", "running");

      await expect(
        night({ units: [unit("unit-1")], recoverStaleAfterMs: 60_000, sleep: async () => {} }),
      ).rejects.toThrow(/still live/);
      expect(rig.effects()).toEqual([]);
    });
  });

  describe("rounds", () => {
    const back = (reason: string): Check => ({ state: "back", to: "rewrite", reason });
    const passed: Check = { state: "done", evidence: "the rehearsal passed" };
    /** The rehearsal fails in every round before `last`. */
    const failsUntil =
      (last: number): Verdict =>
      (_unit, round) =>
        round < last ? back(`rehearsal failed in round ${round}`) : passed;
    const times = (name: string) => rig.effects().filter((effect) => effect === name).length;
    const rounds = async (unitId: string, stage: string) =>
      (await runsOf(unitId, stage)).map((run) => [run.metadata?.["round"], run.metadata?.["attempt"]]);

    it("sends the unit back to the stage it names, and runs again only the stages from there on", async () => {
      const results = await night({ units: [unit("unit-1")], stages: roundStages(rig, failsUntil(3)) });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
      expect(rig.effects()).toEqual([
        "unit-1/plan",
        "unit-1/rewrite",
        "unit-1/rehearse",
        "unit-1/rewrite",
        "unit-1/rehearse",
        "unit-1/rewrite",
        "unit-1/rehearse",
      ]);
      expect(await rounds("unit-1", "plan")).toEqual([[1, 1]]);
      expect(await rounds("unit-1", "rewrite")).toEqual([[1, 1], [2, 1], [3, 1]]);
      expect(await rounds("unit-1", "rehearse")).toEqual([[1, 1], [2, 1], [3, 1]]);
    });

    it("logs one line for each return: from which role to which, the new round and the reason", async () => {
      await night({ units: [unit("unit-1")], stages: roundStages(rig, failsUntil(3)) });

      const lines = events().filter(([, message]) => message.includes("sent back"));
      expect(lines).toEqual([
        ["Supervisor", "unit-1: sent back from Rehearser to Rewriter, round 2: rehearsal failed in round 1"],
        ["Supervisor", "unit-1: sent back from Rehearser to Rewriter, round 3: rehearsal failed in round 2"],
      ]);
    });

    it("hands the round to check, agent, input and recover", async () => {
      rig.script["unit-1/rewrite"] = ["crash", "work", "crash"];
      const seen: Record<string, number[]> = { check: [], agent: [], input: [], recover: [] };
      const [plan, rewrite, rehearse] = roundStages(rig, failsUntil(2)) as [Stage, Stage, Stage];
      const spied: Stage = {
        ...rewrite,
        check: (u, round) => (seen["check"]!.push(round), rewrite.check(u, round)),
        agent: (u, round) => (seen["agent"]!.push(round), rewrite.agent(u, round)),
        input: (u, round) => (seen["input"]!.push(round), rewrite.input(u, round)),
        recover: async (_u, round) => {
          seen["recover"]!.push(round);
        },
      };

      const results = await night({ units: [unit("unit-1")], stages: [plan, spied, rehearse] });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
      expect(seen["agent"]).toEqual([1, 1, 2, 2]);
      expect(seen["input"]).toEqual([1, 1, 2, 2]);
      expect(seen["recover"]).toEqual([1, 2]);
      expect(new Set(seen["check"])).toEqual(new Set([1, 2]));
    });

    it("counts attempts per stage and round: a new round starts with none used", async () => {
      rig.script["unit-1/rewrite"] = ["crash", "work", "crash", "work"];

      const results = await night({ units: [unit("unit-1")], stages: roundStages(rig, failsUntil(2)), maxAttempts: 2 });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
      expect(await rounds("unit-1", "rewrite")).toEqual([[1, 1], [1, 2], [2, 1], [2, 2]]);
    });

    it.each([
      ["a stage that does not exist", "nowhere", /"nowhere".*no stage/],
      ["the stage itself", "rehearse", /"rehearse".*not earlier/],
      ["a later stage", "rewrite", /"rewrite".*not earlier/],
    ])("parks the unit that is sent back to %s", async (_name, to, reason) => {
      const stages = [
        rig.stages[PLAN]!,
        { ...rig.stages[REHEARSE]!, check: async (): Promise<Check> => ({ state: "back", to, reason: "it failed" }) },
        rig.stages[2]!,
      ];

      const results = await night({ units: [unit("unit-1")], stages });

      expect(results).toEqual([{ unit: "unit-1", state: "parked", stage: "rehearse", reason: expect.stringMatching(reason) }]);
      expect(results[0]!.reason).toContain("it failed");
      expect(rig.effects()).toEqual(["unit-1/plan"]);
    });

    it("parks a unit that would start a round beyond maxRounds, with the last reason; the default is 4", async () => {
      const results = await night({ units: [unit("unit-1")], stages: roundStages(rig, failsUntil(Infinity)) });

      expect(results).toEqual([
        { unit: "unit-1", state: "parked", stage: "rehearse", reason: "rehearsal failed in round 4" },
      ]);
      expect(times("unit-1/rewrite")).toBe(4);
      expect(times("unit-1/rehearse")).toBe(4);
      expect(messages()).toContain("unit-1: parked at rehearse: rehearsal failed in round 4");
    });

    it("honours a custom maxRounds, which is separate from maxAttempts", async () => {
      const results = await night({
        units: [unit("unit-1")],
        stages: roundStages(rig, failsUntil(Infinity)),
        maxRounds: 2,
        maxAttempts: 1,
      });

      expect(results).toEqual([
        { unit: "unit-1", state: "parked", stage: "rehearse", reason: "rehearsal failed in round 2" },
      ]);
      expect(times("unit-1/rewrite")).toBe(2);
    });

    it("refuses a nonsensical maxRounds before anything runs", async () => {
      await expect(night({ maxRounds: 0 })).rejects.toThrow(/maxRounds/);
      await expect(night({ maxRounds: 1.5 })).rejects.toThrow(/maxRounds/);
      expect(await rig.store.list()).toHaveLength(0);
    });

    it("takes a run written before rounds existed for a run of round 1", async () => {
      await rig.store.create({
        agent: rig.stages[PLAN]!.agent(unit("unit-1"), 1),
        input: { input: "unit-1 plan" },
        status: "failed",
        metadata: { unit: "unit-1", stage: "plan", attempt: 1 },
      });
      const checked: number[] = [];
      const stages = only(PLAN, {
        check: async (u, round) => {
          checked.push(round);
          return rig.stages[PLAN]!.check(u, round);
        },
      });

      const results = await night({ units: [unit("unit-1")], stages, maxAttempts: 1 });

      expect(results).toEqual([{ unit: "unit-1", state: "parked", stage: "plan", reason: "run ended failed" }]);
      expect(new Set(checked)).toEqual(new Set([1]));
    });

    it("starts again in the highest round the store holds for the unit", async () => {
      const first = await night({ units: [unit("unit-1")], stages: roundStages(rig, failsUntil(Infinity)), maxRounds: 2 });
      expect(first[0]!.state).toBe("parked");
      const checked: number[] = [];
      const [plan, rewrite, rehearse] = roundStages(rig, failsUntil(3)) as [Stage, Stage, Stage];
      const watching: Stage = {
        ...plan,
        check: async (u, round) => {
          checked.push(round);
          return plan.check(u, round);
        },
      };

      const results = await night({ units: [unit("unit-1")], stages: [watching, rewrite, rehearse], maxRounds: 3 });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
      expect(checked[0]).toBe(2);
      expect(await rounds("unit-1", "rewrite")).toEqual([[1, 1], [2, 1], [3, 1]]);
    });
  });

  describe("isInterrupted", () => {
    const base = { status: "failed", error: "its external effect is indeterminate", metadata: { recoveredAt: "x" } };
    const as = (patch: object) => ({ ...base, ...patch }) as unknown as DurableRunRecord;

    it("tells a kill apart from a failure", () => {
      expect(isInterrupted(as({}))).toBe(true);
      expect(isInterrupted(as({ metadata: {} }))).toBe(false);
      expect(isInterrupted(as({ metadata: undefined }))).toBe(false);
      expect(isInterrupted(as({ error: "model unavailable" }))).toBe(false);
      expect(isInterrupted(as({ error: undefined }))).toBe(false);
      expect(isInterrupted(as({ status: "succeeded" }))).toBe(false);
    });
  });

  describe("stopping", () => {
    it("finishes the current stage and starts nothing new when the signal aborts", async () => {
      const controller = new AbortController();
      const stages = [
        rig.stages[PLAN]!,
        {
          ...rig.stages[REHEARSE]!,
          check: async (u) => {
            const state = await rig.stages[REHEARSE]!.check(u, 1);
            if (state.state === "done") controller.abort();
            return state;
          },
        },
        rig.stages[2]!,
      ] satisfies Stage[];

      const results = await night({ stages, signal: controller.signal });

      expect(results).toEqual([]);
      expect(rig.effects()).toEqual(["unit-1/plan", "unit-1/rehearse"]);
      expect(messages().some((m) => m.includes("handed to Rewriter"))).toBe(false);
      expect(events().at(-1)).toEqual(["Supervisor", "night over: 0 done, 0 waiting, 0 parked, 2 not finished (stopped)"]);
    });

    it("keeps the units that finished before the abort and skips the rest", async () => {
      const controller = new AbortController();
      const stages = [
        rig.stages[PLAN]!,
        rig.stages[REHEARSE]!,
        {
          ...rig.stages[2]!,
          check: async (u) => {
            const state = await rig.stages[2]!.check(u, 1);
            if (state.state === "done") controller.abort();
            return state;
          },
        },
      ] satisfies Stage[];

      const results = await night({ stages, signal: controller.signal });

      expect(results).toEqual([{ unit: "unit-1", state: "done" }]);
      expect(rig.effects().some((e) => e.startsWith("unit-2"))).toBe(false);
    });

    it("does not retry a failed attempt once aborted", async () => {
      const controller = new AbortController();
      rig.script["unit-1/plan"] = ["crash"];
      const stages = only(PLAN, {
        recover: async () => {
          controller.abort();
        },
      });

      const results = await night({ units: [unit("unit-1")], stages, signal: controller.signal });

      expect(results).toEqual([]);
      expect(await runsOf("unit-1", "plan")).toHaveLength(1);
    });

    it("does nothing at all when it is already aborted", async () => {
      const controller = new AbortController();
      controller.abort();

      const results = await night({ signal: controller.signal });

      expect(results).toEqual([]);
      expect(await rig.store.list()).toHaveLength(0);
      expect(rig.effects()).toEqual([]);
    });
  });
});
