import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findingText } from "../../src/crew/desk.ts";
import { openEvidence, reviewShape } from "../../src/crew/evidence.ts";
import { cleanUp, tempDir } from "./support.ts";

afterEach(cleanUp);

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const review = { model: "m", verdict: "pass" as const, sentBack: false, findings: [], dropped: [] };

function world() {
  const folder = join(tempDir(), "runs", "d1", "d1-demo");
  const evidence = openEvidence({ folder, unit: "d1-demo", scrub: (value) => value });
  return { folder, evidence };
}

describe("openEvidence", () => {
  it("reads back what it wrote for the same sha and round, and leaves no half-written file", () => {
    const { folder, evidence } = world();
    evidence.write("review-2", { sha: SHA, round: 2 }, review);
    expect(evidence.read("review-2", { sha: SHA, round: 2 }, reviewShape)).toMatchObject(review);
    expect(readdirSync(folder)).toEqual(["review-2.json"]);
    expect(JSON.parse(readFileSync(join(folder, "review-2.json"), "utf8"))).toMatchObject({ unit: "d1-demo", round: 2, sha: SHA });
  });

  it("still reads a review of an earlier night, whose findings name no change", () => {
    const { evidence } = world();
    const finding = { file: "a.ts", quote: "const a = 1;", problem: "the name lies" };
    evidence.write("review-1", { sha: SHA, round: 1 }, { ...review, findings: [finding] });
    const read = evidence.read("review-1", { sha: SHA, round: 1 }, reviewShape);
    expect(read?.findings).toEqual([finding]);
    expect(read?.findings.map(findingText)).toEqual(['a.ts, at "const a = 1;": the name lies']);
  });

  it("does not take a file about another sha, round or unit for evidence", () => {
    const { folder, evidence } = world();
    evidence.write("review-1", { sha: SHA, round: 1 }, review);
    expect(evidence.read("review-1", { sha: OTHER, round: 1 }, reviewShape)).toBeUndefined();
    expect(evidence.read("review-1", { sha: SHA, round: 2 }, reviewShape)).toBeUndefined();
    const stranger = openEvidence({ folder, unit: "d2-demo", scrub: (value) => value });
    expect(stranger.read("review-1", { sha: SHA, round: 1 }, reviewShape)).toBeUndefined();
  });

  it("takes a missing, broken or incomplete file for no evidence", () => {
    const { folder, evidence } = world();
    const about = { sha: SHA, round: 1 };
    expect(evidence.read("review-1", about, reviewShape)).toBeUndefined();
    mkdirSync(folder, { recursive: true });
    for (const text of ["{half", "null", JSON.stringify({ unit: "d1-demo", ...about, verdict: "pass" })]) {
      writeFileSync(join(folder, "review-1.json"), text);
      expect(evidence.read("review-1", about, reviewShape)).toBeUndefined();
    }
  });

  it("scrubs what it writes", () => {
    const { folder } = world();
    const evidence = openEvidence({ folder, unit: "d1-demo", scrub: (value) => JSON.parse(JSON.stringify(value).replaceAll("hush", "<token>")) });
    evidence.write("review-1", { sha: SHA, round: 1 }, { ...review, model: "hush" });
    expect(readFileSync(join(folder, "review-1.json"), "utf8")).not.toContain("hush");
  });
});
