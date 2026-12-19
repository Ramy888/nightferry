import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import type { CrewModel } from "../../src/crew/models.ts";
import { openEvidence } from "../../src/crew/evidence.ts";
import { logBegin } from "../../src/crew/record.ts";
import type { NightPlace } from "../../src/crew/record.ts";
import { openNightLog } from "../../src/night/log.ts";
import { tempDir } from "./support.ts";

export const BASE = "0".repeat(40);
export const shaOf = (digit: string): string => digit.repeat(40);

export const migrationOf = (target: string): string => `20261201_${target}`;

/** One run of the judge in which a writer failed this often while the migration ran, and once more afterwards. */
const runWith = (failed: number) => ({
  writerErrors: failed > 0 ? { "insert-item": { "42703": failed } } : {},
  overlap: { "old:insert-item": { errors: failed > 0 ? { "42703": 1 } : {} } },
});

export const judgedAs = (target: string, sha: string, reasons: string[], blockedMs: number, failed = 0) => ({
  target,
  sha,
  rows: 1000,
  verdict: reasons.length === 0 ? "safe" : "hurts",
  reasons,
  blockedMs,
  boundMs: 250,
  runs: [runWith(failed), runWith(0)],
});

export interface RoundGiven {
  sha: string;
  reasons?: string[];
  findings?: { file: string; quote: string; problem: string; change?: string }[];
  sentBack?: boolean;
  gate?: "passed" | "failed";
  contracts?: { file: string; drops: string[] }[];
  url?: string;
  summary?: string;
}

export function openMorning(night = "d21") {
  const repo = tempDir();
  const place: NightPlace = { repo, night, scrub: (value) => value };
  const folder = join(repo, "runs", night);
  let clock = Date.parse("2026-12-21T22:00:00Z");
  const log = openNightLog(join(folder, "night.log"), { now: () => new Date(clock) });
  const idOf = (target: string) => `${night}-${target}`;
  const evidenceOf = (target: string) => openEvidence({ folder: join(folder, idOf(target)), unit: idOf(target), scrub: place.scrub });
  const read = (name: string): string => readFileSync(join(folder, name), "utf8");
  return {
    place,
    log,
    read,
    write: (name: string, text: string) => writeFileSync(join(folder, name), text),
    pass: (minutes: number) => void (clock += minutes * 60_000),
    begin: (...targets: string[]) => logBegin(log, false, targets.map((target) => ({ id: idOf(target), target, migration: migrationOf(target) }))),
    end: () => log("Supervisor", "night over: 4 done, 0 waiting, 0 parked"),
    say: (target: string, role: string, text: string) => log(role, `${idOf(target)}: ${text}`),
    original: (target: string, reasons: string[], blockedMs: number, failed = 0) => {
      const evidence = evidenceOf(target);
      const about = { sha: BASE, round: 1 };
      evidence.write("plan", about, { model: "planner", risks: [], breaksRunningApp: [], approach: "In steps." });
      evidence.write("original", about, { judged: judgedAs(target, BASE, reasons, blockedMs, failed) });
    },
    round: (target: string, round: number, given: RoundGiven) => {
      const { sha, reasons = [], findings = [], sentBack = false, gate, contracts = [], url, summary = "Added the new column beside the old one." } = given;
      const evidence = evidenceOf(target);
      const about = { sha, round };
      log("Rewriter", `${idOf(target)}: round ${round}, handed to Tirion: add a column`);
      evidence.write(`round-${round}`, about, {
        passed: reasons.length === 0,
        reasons,
        changedFiles: ["target/a.ts", "target/b.ts"],
        commands: [],
        judged: judgedAs(target, sha, reasons, reasons.length === 0 ? 12 : 900),
        rewrite: { model: "director", instructions: "i", summary, seconds: 60 },
        contracts,
      });
      if (reasons.length > 0) return;
      evidence.write(`review-${round}`, about, { model: "reviewer", verdict: "pass", sentBack, findings, dropped: [] });
      if (gate === undefined) return;
      evidence.write(`pull-${round}`, about, { number: 5, url });
      evidence.write(`gate-${round}`, about, { pullRequest: 5, verdict: gate, conditions: gate === "failed" ? ["new_coverage is 41"] : [], issues: [] });
    },
  };
}

export type Morning = ReturnType<typeof openMorning>;

/** A model that files these summaries, one per call, and keeps what it was shown. */
export function summariser(...summaries: string[]): CrewModel & { shown: string[] } {
  const shown: string[] = [];
  const provider = functionModel({
    id: "scripted",
    respond: (request) => {
      shown.push(JSON.stringify(request.messages));
      const summary = summaries.shift();
      if (summary === undefined) return { content: "I have nothing to file." };
      return { toolCalls: [{ id: `call-${shown.length}`, name: "file_summary", arguments: { summary } }] };
    },
  });
  return { provider, answeredBy: () => "scripted-model", shown };
}
