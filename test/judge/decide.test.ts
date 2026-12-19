import { describe, expect, it } from "vitest";
import { decide, type Evidence, type RunResult } from "../../src/judge/decide.ts";
import type { WriterStats } from "../../src/rehearsal/writers.ts";
import { after, before } from "./schemas.ts";

const stats = (extra: Partial<WriterStats> = {}): WriterStats => ({
  attempts: 10,
  successes: 10,
  errors: {},
  maxMs: 4,
  p50Ms: 1,
  p99Ms: 4,
  ...extra,
});

const goodRun = (extra: Partial<RunResult> = {}): RunResult => ({
  outcome: { status: "completed" },
  durationMs: 50,
  baselineMaxMs: 10,
  longestBlockedWriteMs: 20,
  writers: { save: stats() },
  locks: {},
  rewrittenTables: [],
  writerErrors: {},
  overlap: { "old:save": stats(), "new:save": stats() },
  agree: [{ name: "both agree", count: 0 }],
  lostWrites: [],
  rows: { t: 110 },
  inserted: { t: 10 },
  schema: after(),
  ...extra,
});

const judge = (runs: RunResult[], extra: Partial<Evidence> = {}) =>
  decide({ runs, before: before(), templateRows: { t: 100 }, original: after(), ...extra });

const reasonsFor = (extra: Partial<RunResult>) => {
  const { verdict, reasons } = judge([goodRun(), goodRun(extra), goodRun()]);
  expect(verdict).toBe("hurts");
  return reasons;
};

describe("decide", () => {
  it("calls a migration safe when every run measured nothing wrong", () => {
    expect(judge([goodRun(), goodRun(), goodRun()])).toEqual({
      blockedMs: 20,
      boundMs: 250,
      missing: [],
      loosened: [],
      destroyed: [],
      verdict: "safe",
      reasons: [],
    });
  });

  it("refuses to decide on no runs at all", () => {
    expect(() => judge([])).toThrow("nothing was measured");
  });

  it("names the SQLSTATE and the message of a migration that failed in one run", () => {
    expect(reasonsFor({ outcome: { status: "failed", sqlstate: "42P01", message: "no such table" } })).toEqual([
      "the migration failed with 42P01 (undefined table): no such table",
    ]);
  });

  it("reports a migration that failed outside SQL", () => {
    expect(reasonsFor({ outcome: { status: "failed", message: "x is not a function" } })).toEqual(["the migration failed: x is not a function"]);
  });

  it("adds up a writer's errors during the migration over the runs", () => {
    const run = goodRun({ writerErrors: { save: { "40P01": 2 } } });
    expect(judge([run, run, goodRun()]).reasons).toEqual(["save failed 4 times with 40P01 (deadlock detected) while the migration ran"]);
  });

  it("tells the old writers' errors after the migration from the new ones'", () => {
    const overlap = {
      "old:save": stats({ successes: 0, errors: { "42703": 412 } }),
      "new:save": stats({ errors: { "99999": 1 } }),
    };
    expect(reasonsFor({ overlap })).toEqual([
      "save failed 412 times with 42703 (undefined column) after the migration",
      "save of the next release failed 1 time with 99999 after the migration",
    ]);
  });

  it("does not take a writer that never finished a write as a pass", () => {
    const overlap = { "old:save": stats(), "new:save": stats({ successes: 0 }) };
    expect(reasonsFor({ overlap })).toEqual(["save of the next release never succeeded while both releases ran together"]);
  });

  it("refuses to decide when a writer made no attempt, during the migration or after it", () => {
    const none = stats({ attempts: 0, successes: 0 });
    expect(() => judge([goodRun(), goodRun({ overlap: { "old:save": stats(), "new:save": none } })])).toThrow(
      "save of the next release made no attempt while both releases ran together, so nothing was measured",
    );
    expect(() => judge([goodRun({ writers: { save: none } })])).toThrow(
      "save made no attempt while the migration ran, so nothing was measured",
    );
  });

  it("does not take an overlap without writers or without agree answers as a pass", () => {
    expect(reasonsFor({ overlap: {} })).toEqual(["no writer ran after the migration"]);
    expect(reasonsFor({ agree: [] })).toEqual(["nothing checked that the two releases agree"]);
  });

  it("reports rows that disagree and an agree query that fails", () => {
    const agree = [
      { name: "both agree", count: 12 },
      { name: "nothing lost", sqlstate: "42703", message: 'column "x" does not exist' },
    ];
    expect(reasonsFor({ agree })).toEqual([
      '"both agree" does not hold for 12 rows',
      '"nothing lost" could not be checked: 42703 (undefined column), column "x" does not exist',
    ]);
  });

  it("does not take an unreadable agree answer as a pass", () => {
    expect(reasonsFor({ agree: [{ name: "both agree", count: Number.NaN }] })).toHaveLength(1);
  });

  it("repeats what the writers lost", () => {
    expect(reasonsFor({ lostWrites: ["save wrote 5 to a, but 6 was stored"] })).toEqual(["save wrote 5 to a, but 6 was stored"]);
  });

  it("counts the rows the writers added, so they cannot hide deleted ones", () => {
    expect(reasonsFor({ rows: { t: 105 } })).toEqual(["t lost 5 rows: it has 105, and should have at least 100 from before plus 10 the writers added"]);
  });

  it("does not take a table that could not be counted as a pass", () => {
    expect(reasonsFor({ rows: { t: null } })).toEqual(["the rows of t could not be counted"]);
    expect(reasonsFor({ rows: {} })).toEqual(["the rows of t could not be counted"]);
  });

  it("turns each schema difference found in any run into one reason", () => {
    const empty = goodRun({ schema: before() });
    const { missing, reasons, verdict } = judge([goodRun(), empty, empty]);
    expect(verdict).toBe("hurts");
    expect(missing).toHaveLength(4);
    expect(reasons).toEqual(missing.map((sentence) => `missing: ${sentence}`));
  });

  it("has nothing missing when the original itself is judged, and still reports what it destroys", () => {
    const schema = before();
    delete schema.t!.columns.a;
    const { missing, loosened, destroyed, verdict, reasons } = judge([goodRun({ schema })], { original: undefined });
    expect({ missing, loosened, destroyed, verdict }).toEqual({ missing: [], loosened: [], destroyed: ["column t.a is gone"], verdict: "hurts" });
    expect(reasons).toEqual(["destroyed: column t.a is gone; this needs a person's signature"]);
  });

  it("uses the median blocked write, so one slow run does not decide", () => {
    const slow = goodRun({ longestBlockedWriteMs: 9000 });
    expect(judge([goodRun(), slow, goodRun()])).toMatchObject({ blockedMs: 20, verdict: "safe" });
    expect(judge([slow, slow, goodRun()])).toMatchObject({ blockedMs: 9000, verdict: "hurts" });
  });

  it("takes the mean of the middle two of an even number of runs", () => {
    expect(judge([goodRun({ longestBlockedWriteMs: 100 }), goodRun({ longestBlockedWriteMs: 200 })]).blockedMs).toBe(150);
  });

  it("names the slowest writer and the lock, with the numbers", () => {
    const run = goodRun({
      longestBlockedWriteMs: 4120.4,
      writers: { save: stats({ maxMs: 4120.4 }), read: stats() },
      locks: { t: { mode: "AccessExclusiveLock", maxWaitMs: 4100 } },
    });
    expect(judge([run]).reasons).toEqual([
      "save was blocked for 4120 ms (median of 1 run), over the bound of 250 ms; writes waited on t (AccessExclusiveLock)",
    ]);
  });

  it("raises the bound to three times a slow baseline, and allows exactly the bound", () => {
    const run = (longestBlockedWriteMs: number) => goodRun({ baselineMaxMs: 200, longestBlockedWriteMs });
    expect(judge([run(600)])).toMatchObject({ boundMs: 600, verdict: "safe" });
    expect(judge([run(601)]).verdict).toBe("hurts");
  });
});
