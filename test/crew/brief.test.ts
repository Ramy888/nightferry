import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { rewriterInput, skepticInput, tirionBrief } from "../../src/crew/brief.ts";
import type { Desk } from "../../src/crew/desk.ts";
import { openEvidence } from "../../src/crew/evidence.ts";
import type { Judged } from "../../src/crew/evidence.ts";
import { certificates } from "../../target/certificates/target.ts";
import { cleanUp, tempDir } from "./support.ts";

afterEach(cleanUp);

const judged: Judged = { sha: "a".repeat(40), target: "certificates", rows: 1000, verdict: "hurts", reasons: ["blocked"], blockedMs: 2100, boundMs: 250, runs: [] };
const plan = { model: "m", risks: [], breaksRunningApp: [], approach: "Add a column." };

function deskWith(folders: readonly string[]): Desk {
  const worktree = tempDir();
  for (const folder of [certificates.migrations, ...folders]) mkdirSync(join(worktree, folder), { recursive: true });
  const evidence = openEvidence({ folder: join(worktree, "evidence"), unit: "n-certificates", scrub: (value) => value });
  return { unit: "n-certificates", target: certificates, worktree, base: judged.sha, files: worktree, evidence, notes: evidence };
}

const readers: [string, (desk: Desk) => string][] = [
  ["Tirion", (desk) => tirionBrief({ desk, original: judged, instructions: "Add a column.", past: [] })],
  ["the Rewriter", (desk) => rewriterInput({ desk, plan, original: judged, source: "select 1", past: [] })],
  ["the Skeptic", (desk) => skepticInput({ desk, diff: "+select 1", original: judged, judged })],
];

const MOVE_APP = "Move the app code in target/certificates/src";

describe("a target without app code", () => {
  it.each(readers)("is described as such to %s", (_who, told) => {
    const text = told(deskWith([]));
    expect(text).toContain("has no app code");
    expect(text).toContain("the statements in target/certificates/writers.ts");
    expect(text).toContain("Add nothing that imitates an app");
    expect(text).not.toContain("target/certificates/src");
  });
});

describe("a target with app code", () => {
  it.each(readers)("is not described as having none to %s", (_who, told) => {
    expect(told(deskWith(["target/certificates/src"]))).not.toContain("no app code");
  });

  it("has Tirion move it", () => {
    const [, told] = readers[0]!;
    expect(told(deskWith(["target/certificates/src"]))).toContain(MOVE_APP);
  });
});
