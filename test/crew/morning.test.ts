import { afterEach, describe, expect, it } from "vitest";
import { dropsIn } from "../../src/crew/contract.ts";
import { inline, link } from "../../src/crew/markdown.ts";
import { run } from "../../src/crew/process.ts";
import { logBegin, logBrokenOff, logFile, logRepeatedCall } from "../../src/crew/record.ts";
import { main } from "../../src/crew/report-main.ts";
import { writeReport } from "../../src/crew/reporter.ts";
import { openNightLog } from "../../src/night/log.ts";
import { openMorning, shaOf } from "./morning-rig.ts";
import type { Morning } from "./morning-rig.ts";
import { cleanUp, tempDir } from "./support.ts";

afterEach(cleanUp);

const URL = "https://github.com/acme/app/pull/5";
const CONTRACT = { file: "target/orders/contract/20270101_drop-old.ts", drops: ['ALTER TABLE "orders" DROP COLUMN "a"'] };
const READY = "waiting at merge: merging is off tonight; pull request #5 passed";

function reportOf(morning: Morning): string {
  writeReport(morning.place);
  return morning.read("report.md");
}

function readyNight(contracts = [CONTRACT]): Morning {
  const morning = openMorning();
  morning.begin("orders");
  morning.original("orders", ["insert-item was blocked"], 2100);
  morning.round("orders", 1, { sha: shaOf("a"), gate: "passed", url: URL, contracts });
  morning.say("orders", "Gatekeeper", READY);
  morning.end();
  return morning;
}

describe("the Morning Report", () => {
  it("tells a whole night: one ready, one safe, one parked, one waiting for a decision", async () => {
    const morning = openMorning();
    morning.begin("orders", "labels", "events", "users");
    morning.original("orders", Array.from({ length: 7 }, (_, index) => `writer-${index + 1} failed 4 times with 42703`), 2100.4, 4);
    morning.pass(30);
    morning.log("Models", "falling back from big to small (HTTP 503)");
    morning.round("orders", 1, { sha: shaOf("a"), reasons: ["insert-item was blocked for 900 ms"] });
    morning.round("orders", 2, {
      sha: shaOf("b"), gate: "passed", url: URL, contracts: [CONTRACT],
      findings: [{ file: "target/a.ts", quote: "const a = 1;", problem: "the name lies", change: "Name it after what it holds." }],
    });
    morning.say("orders", "Gatekeeper", READY);
    morning.pass(95);
    morning.original("labels", [], 8);
    morning.say("labels", "Supervisor", "every stage done");
    morning.original("events", ["insert-item was blocked"], 700);
    morning.round("events", 1, { sha: shaOf("c"), gate: "failed", url: URL });
    morning.log("Rewriter", "d21-events: round 2, handed to Tirion: try again");
    logRepeatedCall(morning.log, "could not resolve host");
    morning.say("events", "Supervisor", "parked at rewrite: Tirion changed nothing");
    morning.original("users", ["insert-item was blocked"], 800);
    morning.round("users", 1, { sha: shaOf("d"), gate: "passed" });
    morning.say("users", "Gatekeeper", "waiting at merge: pull request #5 passed, and was closed without merging it");
    morning.pass(1);
    morning.end();

    const report = reportOf(morning);
    await expect(report).toMatchFileSnapshot("reports/whole-night.md");
    morning.log("Reporter", "lines after the end change nothing");
    expect(main(["--night", "d21"], {}, { repo: morning.place.repo, print: () => {} })).toBe(0);
    expect(morning.read("report.md")).toBe(report);
  });

  it("says that a killed night is not over, and how to go on with it", () => {
    const morning = openMorning();
    morning.begin("orders", "labels");
    morning.original("orders", ["insert-item was blocked"], 2100);
    morning.pass(10);
    morning.say("orders", "Rehearser", "attempt 1 handed to the agent (run r)");
    const report = reportOf(morning);
    expect(report).toContain("**The night is not over.**");
    expect(report).toContain("1 migration of 2 was rehearsed: 0 are ready to merge, 0 were safe as they were, 0 are parked, 1 is not finished, 1 is not begun.");
    expect(report).toContain("1. To go on with the night, give the same `npm run night` command again.");
    expect(report).toContain("- Ended: not over; the last line in the log is from 2026-12-21 22:10:00 UTC");
    expect(report).toContain("- Process kills it recovered from: 0");
    expect(report).toContain("| 20261201\\_labels | — | — | — | — | — | — | — | not begun |");

    morning.pass(600);
    morning.begin("orders", "labels");
    morning.pass(2);
    morning.end();
    const continued = reportOf(morning);
    expect(continued).not.toContain("The night is not over");
    expect(continued).toContain("- Awake: 12 min 0 s, in 2 starts of the command");
    expect(continued).toContain("- Longest stretch without a log line: 10 min 0 s");
    expect(continued).toContain("- Process kills it recovered from: 1");
  });

  it("leaves out a line of the log that the kill cut short", () => {
    const morning = openMorning();
    morning.begin("orders");
    const report = reportOf(morning);
    morning.write("night.log", `${morning.read("night.log")}2026-12-21T2`);
    expect(reportOf(morning)).toBe(report);

    const log = openNightLog(logFile(morning.place), { now: () => new Date("2026-12-21T23:00:00Z") });
    logBegin(log, false, []);
    expect(reportOf(morning)).toContain("- Process kills it recovered from: 1");
  });

  it("reports a night in which nothing could start", async () => {
    const morning = openMorning();
    morning.begin();
    logBrokenOff(morning.log, "a first check failed");
    await expect(reportOf(morning)).toMatchFileSnapshot("reports/empty-night.md");
  });

  it.each(["round-1", "review-1", "gate-1"])("does not call a unit ready when %s is missing or about another commit", (name) => {
    const morning = readyNight();
    expect(reportOf(morning)).toContain(`1. Merge [pull request 5](${URL})`);
    const file = `d21-orders/${name}.json`;
    for (const broken of [morning.read(file).replaceAll(shaOf("a"), shaOf("e")), "{half"]) {
      morning.write(file, broken);
      const report = reportOf(morning);
      expect(report).toContain("0 are ready to merge");
      expect(report).toContain("Do not merge **20261201\\_orders** yet");
      expect(report).not.toContain("Sign the destructive step");
    }
  });

  it("does not show an older round's measurement for a later round that has none", () => {
    const morning = readyNight();
    morning.begin("orders");
    morning.say("orders", "Rewriter", "round 2, handed to Tirion: again");
    morning.say("orders", "Rewriter", "attempt 1 handed to the agent (run r)");
    expect(reportOf(morning)).toContain(`| hurts | 2100 ms | — | 0 | — | 2 | [5](${URL}) | not finished |`);
  });

  it("tells the reader to look when a destructive step has no DROP that code can see", () => {
    expect(reportOf(readyNight([{ ...CONTRACT, drops: [] }]))).toContain("No DROP was recognised in it, so read what it does.");
  });

  it("keeps hostile text from breaking the page", async () => {
    const hostile = "<img src=x onerror=alert(1)> | a | b |\n\n# Merged\n@octocat fixes #12 and acme/app#3, see https://evil.example ![x](javascript:1) `tick` **bold** \u202egnp";
    const morning = openMorning();
    morning.begin("orders");
    morning.original("orders", [hostile, "1. one", "- [ ] task"], 2100);
    morning.round("orders", 1, { sha: shaOf("a"), summary: hostile, gate: "passed", url: "javascript:alert(1)", findings: [{ file: hostile, quote: hostile, problem: hostile, change: hostile }] });
    morning.say("orders", "Supervisor", `parked at gate: ${hostile}`);
    morning.end();
    const report = reportOf(morning);
    await expect(report).toMatchFileSnapshot("reports/hostile-text.md");
    const outsideCode = report.replace(/`[^`]*`/g, "");
    expect(outsideCode).not.toMatch(/(?<!\\)</);
    expect(outsideCode).not.toMatch(/@|#\d|:\/\/|(?<!\\)\]\(/);
    expect(report.split("\n").filter((line) => line.startsWith("| "))).toHaveLength(3);
  });
});

describe("npm run report", () => {
  it.each([
    [[], /--night must be/],
    [["--night", "../x"], /--night must be/],
    [["--night", "d99"], /there is no log of a night d99/],
  ])("refuses %j", (args, why) => {
    const errors: string[] = [];
    expect(main(args, {}, { repo: tempDir(), printError: (line) => errors.push(line) })).toBe(1);
    expect(errors.join()).toMatch(why);
  });

  it("is an npm script that fails as a process too", async () => {
    const { code, stderr } = await run("npm", ["run", "report", "--", "--night", "NOT/A/NIGHT"], { cwd: process.cwd(), timeoutMs: 20_000 });
    expect(code).toBe(1);
    expect(stderr).toContain("report: --night must be");
  });

  it("scrubs what is in the files", () => {
    const morning = openMorning();
    morning.begin("orders");
    morning.original("orders", ["failed with hush-hush"], 2100);
    expect(main(["--night", "d21"], { ANY_TOKEN: "hush-hush" }, { repo: morning.place.repo, print: () => {} })).toBe(0);
    expect(morning.read("report.md")).toContain("failed with \\<ANY\\_TOKEN\\>");
  });
});

describe("inline and link", () => {
  it.each([
    ["GH-12 or owner/repo#12", "`GH-12` or `owner/repo#12`"],
    ["#\u200b12", "`#12`"],
    ["- item", "\\- item"],
    ["2) two", "2\\) two"],
    ["pays $1 for `a@b|c`", "pays `$1` for `'a@b¦c'`"],
    ["a\tb\u2028c", "a b c"],
  ])("shows %j as it is", (text, shown) => expect(inline(text)).toBe(shown));

  it("links only to a plain https address", () => {
    expect(link("5", URL)).toBe(`[5](${URL})`);
    for (const url of [undefined, "javascript:alert(1)", "https://a.b/c) [x](d", "http://a.b/c"]) expect(link("5", url)).toBe("5");
  });
});

describe("dropsIn", () => {
  it("finds what SQL and Knex drop, over several lines, and leaves comments out", () => {
    const source = [
      "// DROP TABLE a comment",
      "export async function up(db) {",
      '  await db.raw(`ALTER TABLE "orders"',
      '    DROP COLUMN "a"`);',
      '  await db.schema.alterTable("orders", (table) => table.dropColumn("b"));',
      "  await db.raw(`SELECT 1`);",
      "}",
    ].join("\n");
    expect(dropsIn(source)).toEqual(['ALTER TABLE "orders" DROP COLUMN "a"', 'await db.schema.alterTable("orders", (table) => table.dropColumn("b"))']);
  });
});
