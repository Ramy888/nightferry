import { describe, expect, it } from "vitest";
import { prove, type Evidence, type NightRow } from "../../src/plug/proof.ts";

const killed: NightRow = { night: 1, ended: "SIGKILL", first: 1, last: 4, batches: 4 };
const finished: NightRow = { night: 2, ended: "finished", first: 5, last: 12, batches: 8 };
const good: Evidence = {
  nights: [killed, finished],
  written: { rows: 90, expected: 90 },
  twice: 0,
  missing: 0,
  writers: { attempts: 50, errors: 0, codes: null, finished: true },
};

const broken = (change: Partial<Evidence>) =>
  prove({ ...good, ...change })
    .filter((claim) => !claim.holds)
    .map((claim) => claim.name);
const valueOf = (evidence: Evidence, name: string) => prove(evidence).find((claim) => claim.name === name)?.value;

describe("prove", () => {
  it("holds for a night that was cut off once and continued", () => {
    expect(broken({})).toEqual([]);
    expect(valueOf(good, "batches before the kill")).toBe("4");
    expect(valueOf(good, "batches after the kill")).toBe("8");
    expect(valueOf(good, "resumed at")).toBe("batch 5");
  });

  it("holds when a second kill came before that night had committed a batch", () => {
    const nights = [killed, { night: 2, ended: "SIGKILL", first: null, last: null, batches: 0 }, { ...finished, night: 3 }];
    expect(broken({ nights })).toEqual([]);
  });

  it.each<[string, Partial<Evidence>, string[]]>([
    ["a batch done again", { nights: [killed, { ...finished, first: 4 }] }, ["resumed at"]],
    ["a batch skipped", { nights: [killed, { ...finished, first: 6 }] }, ["resumed at"]],
    ["a last night that failed", { nights: [killed, { ...finished, ended: "exit 1" }] }, ["how the last night ended"]],
    ["a last night nobody saw end", { nights: [killed, { ...finished, ended: null }] }, ["how the last night ended"]],
    ["rows the backfill missed", { written: { rows: 89, expected: 90 } }, ["rows written by the backfill"]],
    ["nothing to fill", { written: { rows: 0, expected: 0 } }, ["rows written by the backfill"]],
    ["a row written twice", { twice: 1 }, ["rows written more than once"]],
    ["a row without an id", { missing: 1 }, ["rows still without an eventId"]],
    ["a writer's error", { writers: { ...good.writers, errors: 1, codes: "55P03" } }, ["errors of the app's writers"]],
    ["writers that wrote nothing", { writers: { ...good.writers, attempts: 0 } }, ["errors of the app's writers"]],
    ["writers whose count was lost", { writers: { ...good.writers, finished: false } }, ["errors of the app's writers"]],
  ])("does not hold with %s", (_what, change, names) => {
    expect(broken(change)).toEqual(names);
  });

  it("does not hold when nothing was killed", () => {
    expect(broken({ nights: [{ ...finished, night: 1, first: 1 }] })).toEqual([
      "nights cut off by kill -9",
      "batches before the kill",
      "batches after the kill",
      "resumed at",
    ]);
  });
});
