import { existsSync } from "node:fs";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { morningReport } from "../../src/crew/morning.ts";
import { readNight } from "../../src/crew/record.ts";
import { askForSummary, summaryProblems, writeReport } from "../../src/crew/reporter.ts";
import type { SummaryOptions } from "../../src/crew/reporter.ts";
import { migrationOf, openMorning, summariser } from "./morning-rig.ts";
import { cleanUp } from "./support.ts";

afterEach(cleanUp);

const targets = ["orders", "event-outbox"].map((name) => ({ name, migration: migrationOf(name) }));

function morningAfter() {
  const morning = openMorning();
  morning.begin("orders");
  morning.original("orders", ["insert-item was blocked"], 2100);
  morning.say("orders", "Supervisor", "parked at rewrite: Tirion changed nothing");
  morning.end();
  const ask = (model: SummaryOptions["model"], more: Partial<SummaryOptions> = {}) =>
    askForSummary({ place: morning.place, model, log: morning.log, targets, ...more });
  const report = () => {
    writeReport(morning.place);
    return morning.read("report.md");
  };
  return { ...morning, ask, report };
}

const GOOD = "Look at orders: its write was blocked for 2100 ms and it is parked.";

describe("askForSummary", () => {
  it("tells the model why a summary is refused, and keeps the one that holds", async () => {
    const { ask, read, report, place } = morningAfter();
    const model = summariser("All 7 migrations, event-outbox too, are ready.", GOOD);
    expect(await ask(model)).toBe(true);
    expect(model.shown).toHaveLength(2);
    expect(model.shown[1]).toContain("the number 7 is not in the report");
    expect(read("night.log")).toContain('summary is refused: \\"event-outbox\\" is not a migration of this night'.replaceAll("\\", ""));
    expect(JSON.parse(read("summary.json"))).toMatchObject({ model: "scripted-model", text: GOOD });
    const written = report();
    expect(written).toContain(`> ${GOOD}\n>\n> Summary by scripted-model;`);
    expect(written.indexOf(GOOD)).toBeLessThan(written.indexOf("was rehearsed"));
    expect(report()).toBe(written);
    expect(existsSync(join(place.repo, "runs/d21/summary.json"))).toBe(true);
    expect(await ask(summariser())).toBe(true);
  });

  it("does not show a summary of an earlier state of the night", async () => {
    const { ask, report, begin, end } = morningAfter();
    await ask(summariser(GOOD));
    begin("orders");
    end();
    expect(report()).not.toContain(GOOD);
  });

  it("leaves the report without a summary, and says so only in the log, when none holds", async () => {
    const { ask, read, report } = morningAfter();
    const before = report();
    expect(await ask(summariser("All 7 are ready."))).toBe(false);
    expect(read("night.log")).toContain("the report has no summary");
    expect(report()).toBe(before);
  });

  it("gives up on a model that fails, never answers, or is no longer wanted", async () => {
    const { ask, read } = morningAfter();
    const modelThat = (respond: () => Promise<never>) => ({ provider: functionModel({ id: "m", respond }), answeredBy: () => undefined });
    expect(await ask(modelThat(() => Promise.reject(new Error("HTTP 503 everywhere"))))).toBe(false);
    expect(read("night.log")).toContain("HTTP 503 everywhere");
    const silent = modelThat(() => new Promise<never>(() => {}));
    expect(await ask(silent, { timeoutMs: 30 })).toBe(false);
    expect(read("night.log")).toContain("no summary within 30 ms");
    expect(await ask(silent, { signal: AbortSignal.abort(new Error("stopped")) })).toBe(false);
  });

  it("asks no model about a night in which nothing was rehearsed", async () => {
    const { place, log, begin } = openMorning();
    begin("orders");
    const model = summariser(GOOD);
    expect(await askForSummary({ place, model, log, targets })).toBe(false);
    expect(model.shown).toEqual([]);
  });
});

describe("summaryProblems", () => {
  const problems = (summary: string) => {
    const record = readNight(morningAfter().place);
    return summaryProblems(summary, { record, report: morningReport(record), targets });
  };

  it.each([
    GOOD,
    `The night d21 left ${migrationOf("orders")} parked after 2,100 ms.`,
    "word ".repeat(80),
    "No one needs to sign anything.",
  ])("accepts %j", (summary) => expect(problems(summary)).toEqual([]));

  it.each([
    ["word ".repeat(81), "it has 81 words, and may have 80"],
    ["Blocked for 2.1 s.", "the number 2.1 is not in the report"],
    ["Seven are parked.", "the number Seven is not in the report"],
    ["Merge ٧ of them.", "the number ٧ is not in the report"],
    ["Merge event-outbox.", '"event-outbox" is not a migration of this night'],
    ["Merge 20269999_ghost.", '"20269999_ghost" is not a migration of this night'],
  ])("refuses %j", (summary, why) => expect(problems(summary)).toEqual([why]));
});
