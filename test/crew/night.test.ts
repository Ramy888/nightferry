import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { APP, CHANGE, openNightRig, PLAN, SAFE, shownTo, SUMMARY, writes } from "./night-rig.ts";
import { cleanUp, tick, track, waitForFile } from "./support.ts";

const CHILD = fileURLToPath(new URL("./night-child.ts", import.meta.url));
const SECRETS = ["NVIDIA_API_KEY", "SONAR_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "ANY_OTHER_SECRET"];

afterEach(() => {
  cleanUp();
  for (const name of [...SECRETS, "NF_PROBE", "TIRION_FAKE_STATE"]) delete process.env[name];
});

const NEW_APP = { [APP]: "export const column = 'b';\n" };
const good = writes(SAFE, NEW_APP);
const rounds = (log: string) => log.match(/sent back from \w+ to \w+, round \d/g) ?? [];

describe("a night", { timeout: 60_000 }, () => {
  it("takes a migration from hurting to a merged pull request", async () => {
    for (const name of SECRETS) process.env[name] = `hush-${name}`;
    const rig = openNightRig();
    rig.tirion.script([good]);
    expect(await rig.run(["--merge"])).toBe(0);

    const sha = rig.git("rev-parse", `night/${rig.world.night}-demo`);
    const base = rig.git("rev-parse", "main");
    expect(rig.evidence("plan")).toMatchObject({ sha: base, model: "scripted-model", approach: PLAN.approach });
    expect(rig.evidence("original")).toMatchObject({ sha: base, judged: { verdict: "hurts" } });
    expect(rig.evidence("round-1")).toMatchObject({ sha, round: 1, passed: true, changedFiles: [CHANGE, APP], rewrite: { model: "scripted-model" } });
    expect(rig.evidence("review-1")).toMatchObject({ sha, sentBack: false });
    expect(rig.evidence("gate-1")).toMatchObject({ sha, verdict: "passed", pullRequest: 1 });
    expect(rig.gh.merges()).toEqual([["pr", "merge", "1", "--merge", "--match-head-commit", sha]]);
    expect(rig.log()).toContain("pull request #1 is merged");
    expect(rig.log()).toMatch(/Scout, Rewriter, Skeptic, Reporter think with a language model.*\n.*Rehearser, Gatekeeper run code only/);

    const body = rig.gh.state().calls.find((call) => call[1] === "create")?.find((arg) => arg.startsWith("--body="));
    expect(body).toContain("| 2100 ms | 12 ms |");

    const seen = [...rig.probes(), ...rig.tirion.calls()].map(({ env }) => env);
    expect(seen).toHaveLength(4);
    for (const env of seen) expect(env.filter((name) => SECRETS.includes(name))).toEqual([]);
    expect(rig.probes().filter(({ who }) => who === "judge").map(({ original }) => original)).toEqual([false, true]);
    for (const text of [rig.published(), body]) {
      expect(text).not.toContain(rig.world.dir);
      expect(text).not.toContain("hush-");
    }
    expect(rig.published()).toContain("seen in <worktrees>");

    const before = rig.tirion.calls().length + rig.probes().length;
    expect(await rig.run(["--merge"])).toBe(0);
    expect(rig.tirion.calls().length + rig.probes().length).toBe(before);
  });

  it("leaves a Morning Report with the link to merge, the step to sign, and the calls to GitHub it repeated", async () => {
    const contract = "target/demo/contract/3_drop.ts";
    const rig = openNightRig();
    rig.tirion.script([writes(SAFE, { ...NEW_APP, [contract]: 'export const up = (db) => db.raw(`ALTER TABLE "items" DROP COLUMN "a"`);\n' })]);
    rig.gh.update({ plan: { list: [{ fail: "HTTP 502: Bad Gateway" }] } });
    expect(await rig.run([], { gh: { gh: rig.world.gh.command, env: rig.world.gh.env, tries: 2, waitMs: 1 } })).toBe(0);
    const report = rig.report();
    expect(report).toContain(`> ${SUMMARY.summary}`);
    expect(report).toContain("1. Merge [pull request 1](https://github.example/acme/app/pull/1): **2\\_change**.");
    expect(report).toContain(`2. Sign the destructive step \`${contract}\` on the branch \`night/${rig.world.night}-demo\`. It drops: \`ALTER TABLE "items" DROP COLUMN "a"\`.`);
    expect(report).toContain("- Calls to GitHub that had to be repeated: 1");
    expect(report).toContain("| hurts | 2100 ms | 12 ms | — | — | 1 |");
  });

  it("reports a night that an error broke off", async () => {
    const rig = openNightRig();
    const errors: string[] = [];
    const check = () => Promise.reject(new Error("the disk is full"));
    expect(await rig.run([], { check, printError: (line) => errors.push(line) })).toBe(1);
    expect(errors).toEqual(["night: the disk is full"]);
    expect(rig.report()).toContain("night broken off: the disk is full");
    expect(rig.report()).toContain("0 migrations of 1 were rehearsed");
  });

  it("stops before the merge when merging is off", async () => {
    const rig = openNightRig();
    rig.tirion.script([good]);
    expect(await rig.run()).toBe(0);
    expect(rig.log()).toContain("waiting at merge: merging is off tonight; pull request #1 passed");
    expect(rig.gh.merges()).toEqual([]);
  });

  it("sends a rewrite back for what the judge, the tests and the changed files say, until it is right", async () => {
    const rig = openNightRig();
    rig.tirion.script([writes("still slow"), writes(`${SAFE}BROKEN`), writes(SAFE, { "target/demo/writers.ts": "easier" }), writes(SAFE, { "target/demo/writers.ts": "export const writers = 1;\n" })]);
    expect(await rig.run()).toBe(0);
    expect(rounds(rig.log())).toEqual([2, 3, 4].map((round) => `sent back from Rehearser to Rewriter, round ${round}`));
    expect(rig.evidence("round-1")).toMatchObject({ passed: false, judged: { verdict: "hurts" } });
    expect(rig.evidence("round-2")).toMatchObject({ passed: false, commands: [{ passed: true }, { failing: ["FAIL  test/target/demo.test.ts > keeps both columns", "× keeps both columns 3ms", "src/app.ts(1,7): error TS2322: Type mismatch"] }] });
    expect(rig.evidence("round-3")).toMatchObject({ passed: false, commands: [], reasons: [expect.stringContaining("target/demo/writers.ts")] });
    const last = rig.tirion.calls()[3]!;
    expect(last.prompt).toContain("Round 1 was sent back by the re-rehearsal:\n- insert-item was blocked for 2100 ms");
    expect(last.prompt).toContain("keeps both columns");
    expect(last.prompt).toContain("target/demo/writers.ts was changed");
    expect(shownTo(rig.world, "hand_to_tirion")).toContain("Round 3 was sent back");
  });

  it("sends a rewrite back for what the quality gate says", async () => {
    const rig = openNightRig();
    rig.world.gate.push("ERROR");
    rig.tirion.script([good, writes(`${SAFE}// better\n`)]);
    expect(await rig.run(["--merge"])).toBe(0);
    expect(rounds(rig.log())).toEqual(["sent back from Gatekeeper to Rewriter, round 2"]);
    const prompt = rig.tirion.calls()[1]!.prompt;
    expect(prompt).toContain(`typescript:S2871 in ${APP}, line 1: Give a comparator`);
    expect(prompt).toContain("new_coverage is 41 (fails when LT 80)");
    expect(rig.gh.state().prs).toMatchObject([{ number: 1, state: "MERGED", headRefOid: rig.git("rev-parse", `night/${rig.world.night}-demo`) }]);
  });

  it("drops the Skeptic's invented quote, and lets a real one send the unit back only once", async () => {
    const invented = { file: APP, quote: "never written", problem: "made up", change: "Undo it." };
    const real = { file: APP, quote: "export const column = 'b';", problem: "writes only the new shape", change: "Write column a too." };
    const rig = openNightRig();
    rig.world.models["file_review"] = [{ findings: [invented, real], verdict: "send_back" }];
    rig.tirion.script([good, writes(`${SAFE}// again\n`)]);
    expect(await rig.run()).toBe(0);
    expect(rounds(rig.log())).toEqual(["sent back from Skeptic to Rewriter, round 2"]);
    expect(rig.evidence("review-1")).toMatchObject({ sentBack: true, findings: [real], dropped: [invented] });
    expect(rig.evidence("review-2")).toMatchObject({ sentBack: false, findings: [real] });
    expect(rig.gh.state().calls.find((call) => call[1] === "create")?.join()).toContain("writes only the new shape (change: Write column a too.)");
    expect(rig.tirion.calls()[1]!.prompt).toContain("writes only the new shape (change: Write column a too.)");
    expect(rig.report()).toContain("writes only the new shape (change: Write column a too.)");
  });

  it("does not send a unit back for invented quotes alone", async () => {
    const rig = openNightRig();
    rig.world.models["file_review"] = [{ findings: [{ file: "no/such.ts", quote: "x", problem: "made up", change: "Undo it." }], verdict: "send_back" }];
    rig.tirion.script([good]);
    expect(await rig.run()).toBe(0);
    expect(rounds(rig.log())).toEqual([]);
    expect(rig.log()).toContain("1 dropped because the quote is not in the file");
  });

  const praise = { file: APP, quote: "export const column = 'b';", problem: "the backfill can resume" };
  it.each([
    ["a finding without a change", { findings: [praise], verdict: "pass" }, /Invalid input for file_review: .*change/],
    ["a finding with a blank change", { findings: [{ ...praise, change: " " }], verdict: "pass" }, /Invalid input for file_review: .*change/],
    ["send_back without a finding", { findings: [], verdict: "send_back" }, /the review is refused: the verdict is send_back, but there is no finding/],
  ])("refuses %s, tells the Skeptic why and takes its next filing", async (_what, refused, why) => {
    const rig = openNightRig();
    rig.world.models["file_review"] = [refused, { findings: [], verdict: "pass" }];
    rig.tirion.script([good]);
    expect(await rig.run()).toBe(0);
    expect(shownTo(rig.world, "file_review")).toMatch(why);
    expect(rig.evidence("review-1")).toMatchObject({ verdict: "pass", sentBack: false, findings: [], dropped: [] });
  });

  it("refuses a plan that quotes or names what is not there, and tells the Scout why", async () => {
    const wrong = { ...PLAN, risks: [{ ...PLAN.risks[0], statement: "DROP TABLE items" }], breaksRunningApp: [{ writer: "ghost", reason: "r" }] };
    const rig = openNightRig();
    rig.world.models["file_plan"] = [wrong, PLAN];
    rig.tirion.script([good]);
    expect(await rig.run()).toBe(0);
    expect(shownTo(rig.world, "file_plan")).toMatch(/does not contain .*DROP TABLE items.*there is no writer .*ghost.*insert-item/);
    expect(rig.evidence("plan")).toMatchObject({ breaksRunningApp: PLAN.breaksRunningApp });
  });

  it("leaves a migration alone that was safe from the start", async () => {
    const rig = openNightRig(`${SAFE}ALTER TABLE "items" RENAME COLUMN "a" TO "b"`);
    expect(await rig.run(["--merge"])).toBe(0);
    expect(rig.tirion.calls()).toEqual([]);
    expect(rig.gh.state().calls).toEqual([]);
    expect(rig.log().match(/nothing to do, the original is safe/g)).toHaveLength(5);
  });

  it("does not take evidence about another commit, or measured with other rows, for its own", async () => {
    const rig = openNightRig();
    rig.tirion.script([good]);
    await rig.run();
    const file = rig.evidenceFile("round-1");
    writeFileSync(file, readFileSync(file, "utf8").replace(rig.git("rev-parse", `night/${rig.world.night}-demo`), "0".repeat(40)));
    const judged = () => rig.probes().filter(({ who }) => who === "judge").length;
    expect(judged()).toBe(2);
    expect(await rig.run()).toBe(0);
    expect(judged()).toBe(3);
  });

  it("parks a unit when Tirion changes nothing, with that as the reason", async () => {
    const rig = openNightRig();
    expect(await rig.run([], { timing: { maxAttempts: 2 } })).toBe(1);
    expect(rig.tirion.calls()).toHaveLength(2);
    expect(rig.log()).toContain("parked at rewrite: Tirion changed nothing");
  });

  it("never takes a judge without a verdict, or a gate that does not answer, for a result", async () => {
    const judge = openNightRig();
    judge.tirion.script([writes("NO VERDICT")]);
    expect(await judge.run([], { timing: { maxAttempts: 1 } })).toBe(1);
    expect(judge.log()).toContain("parked at verify: the judge reached no verdict (exit 1): judge: lost the database");
    const gate = openNightRig();
    gate.world.gate.push("NONE");
    gate.tirion.script([good]);
    expect(await gate.run(["--merge"], { timing: { maxAttempts: 1 } })).toBe(1);
    expect(gate.log()).toContain("parked at gate: the quality gate gave no verdict");
    expect(gate.gh.merges()).toEqual([]);
  });

  it("goes on after a kill during the rewrite without a second Tirion beside the first", async () => {
    const rig = openNightRig();
    rig.tirion.script([{ do: "hang", ...good }]);
    const config = join(rig.world.dir, "world.json");
    writeFileSync(config, JSON.stringify(rig.world));
    const child = spawn(process.execPath, [CHILD, config], { stdio: "ignore" });
    track(child);
    const exited = once(child, "exit");
    await waitForFile(rig.tirion.started, () => (child.exitCode === null ? undefined : `the child ended with ${child.exitCode}`));
    child.kill("SIGKILL");
    await exited;

    const callsWhileWaiting: number[] = [];
    const sleep = async () => {
      callsWhileWaiting.push(rig.tirion.calls().length);
      writeFileSync(rig.tirion.release, "");
      await tick(20);
    };
    expect(await rig.run([], { orphan: { pollMs: 20, sleep } })).toBe(0);
    expect(new Set(callsWhileWaiting)).toEqual(new Set([1]));
    expect(rig.tirion.calls()).toHaveLength(2);
    expect(rig.log()).toContain("the Tirion of an earlier attempt was still working; waited for it: ended");
    expect(rig.git("log", "--format=%s", `main..night/${rig.world.night}-demo`).split("\n")).toHaveLength(1);
  });
});
