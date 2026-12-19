import { z } from "zod";
import type { GateCondition, GateIssue, GateVerdict } from "../sonar/gate.ts";
import { waitForGate } from "../sonar/gate.ts";
import { FIRST_ROUND, historyOf, isAbout, originalOf, requireCommitOf, requireOriginal, roundOf } from "./desk.ts";
import type { CrewOptions, Desk } from "./desk.ts";
import { gateShape } from "./evidence.ts";
import { judge, measured, testRound } from "./measure.ts";
import { CLOSED } from "./record.ts";
import { pullRequestText } from "./report.ts";
import { describePullRequest, findPullRequest, mergePullRequest, openPullRequest, pullRequestUrl, pushBranch } from "./repo.ts";
import type { FoundPullRequest } from "./repo.ts";
import type { Station } from "./station.ts";
import { brief, clip, messageOf } from "./text.ts";

const GATE_TIMEOUT_MS = 30 * 60_000;
const GATE_POLL_MS = 20_000;

/** What the agents that run code have in common: their tool takes nothing, and its failure is the attempt's. */
const CODE = {
  schema: z.object({}),
  failureEnds: true,
  input: async ({ unit }: Desk, round: number): Promise<string> => `${unit}, round ${round}`,
};

export function rehearse(crew: CrewOptions): Station {
  return {
    ...CODE,
    name: "rehearse",
    role: "Rehearser",
    tool: "rehearse_original",
    description: "Measures the original migration.",
    check: async (desk) => {
      const original = originalOf(crew, desk);
      if (!original) return { state: "open" };
      const why = original.reasons.length > 0 ? `: ${brief(original.reasons)}` : "";
      return { state: "done", evidence: `original ${original.verdict}, ${measured(original)}${why}` };
    },
    work: async (desk) => {
      const judged = await judge(crew, desk, desk.base);
      if (!isAbout(judged, crew, desk, desk.base)) throw new Error(`the judge measured with ${judged.rows} rows, which is not what was asked`);
      desk.evidence.write("original", { sha: desk.base, round: FIRST_ROUND }, { judged });
    },
  };
}

export function verify(crew: CrewOptions): Station {
  return {
    ...CODE,
    name: "verify",
    role: "Rehearser",
    tool: "rehearse_rewrite",
    description: "Checks the changed files, runs the tests and measures the rewrite.",
    check: async (desk, round) => {
      const sha = await requireCommitOf(crew, desk, round);
      const tested = roundOf(crew, desk, sha, round);
      if (!tested) return { state: "open" };
      if (!tested.passed || !tested.judged) return { state: "back", to: "rewrite", reason: brief(tested.reasons) };
      return { state: "done", evidence: `round ${round} is ${tested.judged.verdict}, ${measured(tested.judged)}` };
    },
    work: async (desk, round) => {
      const sha = await requireCommitOf(crew, desk, round);
      desk.evidence.write(`round-${round}`, { sha, round }, await testRound(crew, desk, sha, round));
    },
  };
}

function conditionText({ metricKey, actualValue, comparator, errorThreshold }: GateCondition): string {
  const limit = errorThreshold === undefined ? "" : ` (fails when ${comparator ?? ""} ${errorThreshold})`;
  return `${metricKey} is ${actualValue ?? "unknown"}${limit}`;
}

function issueText({ rule, component, line, message }: GateIssue): string {
  const file = component.slice(component.indexOf(":") + 1);
  return `${rule} in ${file}${line === undefined ? "" : `, line ${line}`}: ${message}`;
}

async function publish(crew: CrewOptions, desk: Desk, round: number, sha: string): Promise<number> {
  const judged = roundOf(crew, desk, sha, round)?.judged;
  if (judged?.verdict !== "safe") throw new Error(`round ${round} has not passed the re-rehearsal`);
  const pushed = await pushBranch({ ...crew.gh, ...crew.git, worktree: desk.worktree, unit: desk.unit });
  if (pushed !== sha) throw new Error(`the branch is at ${pushed}, not at the rehearsed ${sha}`);
  const past = await historyOf(crew, desk, round);
  const report = crew.scrub(pullRequestText({ desk, original: requireOriginal(crew, desk), judged, past }));
  const { number } = await openPullRequest({ ...crew.gh, repo: crew.repo, unit: desk.unit, ...report });
  if (round > FIRST_ROUND) {
    // An older description is no reason to give up a rewrite that passed.
    await describePullRequest({ ...crew.gh, repo: crew.repo, number, ...report }).catch((error: unknown) =>
      crew.log("Gatekeeper", `${desk.unit}: the description of pull request #${number} is out of date: ${clip(messageOf(error), 300)}`),
    );
  }
  return number;
}

/** Kept before the gate is asked, so that a unit parked at the gate still shows its pull request. */
async function recordPullRequest(crew: CrewOptions, desk: Desk, round: number, sha: string, number: number): Promise<void> {
  const url = await pullRequestUrl({ ...crew.gh, repo: crew.repo, number }).catch((error: unknown) => {
    crew.log("Gatekeeper", `${desk.unit}: the link of pull request #${number} is not known: ${clip(messageOf(error), 300)}`);
    return undefined;
  });
  desk.evidence.write(`pull-${round}`, { sha, round }, { number, url });
}

function gateEvidence(pullRequest: number, verdict: Exclude<GateVerdict, { verdict: "timeout" }>): object {
  const failed = verdict.verdict === "failed" ? verdict : { conditions: [], issues: [] };
  return { pullRequest, verdict: verdict.verdict, conditions: failed.conditions.map(conditionText), issues: failed.issues.map(issueText) };
}

export function gate(crew: CrewOptions): Station {
  return {
    ...CODE,
    name: "gate",
    role: "Gatekeeper",
    tool: "ask_gate",
    description: "Opens the pull request and waits for SonarQube's quality gate.",
    check: async (desk, round) => {
      const sha = await requireCommitOf(crew, desk, round);
      const found = desk.evidence.read(`gate-${round}`, { sha, round }, gateShape);
      if (!found) return { state: "open" };
      if (found.verdict === "failed") {
        return { state: "back", to: "rewrite", reason: `the quality gate failed: ${brief([...found.conditions, ...found.issues])}` };
      }
      return { state: "done", evidence: `pull request #${found.pullRequest} passed the quality gate at ${sha.slice(0, 8)}` };
    },
    work: async (desk, round) => {
      const sha = await requireCommitOf(crew, desk, round);
      const pullRequest = await publish(crew, desk, round, sha);
      await recordPullRequest(crew, desk, round, sha, pullRequest);
      crew.log("Gatekeeper", `${desk.unit}: pull request #${pullRequest} is at ${sha.slice(0, 8)}, waiting for the quality gate`);
      const waiting = { timeoutMs: GATE_TIMEOUT_MS, pollMs: GATE_POLL_MS, ...crew.gate };
      const verdict = await waitForGate({ ...waiting, projectKey: crew.projectKey, pullRequest, sha });
      if (verdict.verdict === "timeout") throw new Error(`the quality gate gave no verdict: ${verdict.reason}`);
      desk.evidence.write(`gate-${round}`, { sha, round }, gateEvidence(pullRequest, verdict));
    },
  };
}

async function judgedPullRequest(crew: CrewOptions, desk: Desk, sha: string): Promise<FoundPullRequest> {
  const found = await findPullRequest({ ...crew.gh, repo: crew.repo, unit: desk.unit });
  if (!found) throw new Error("the branch has no pull request");
  if (found.sha !== sha) throw new Error(`pull request #${found.number} is ${found.state} at ${found.sha}, not at the verified ${sha}`);
  return found;
}

export function merge(crew: CrewOptions): Station {
  return {
    ...CODE,
    name: "merge",
    role: "Gatekeeper",
    tool: "merge_pull_request",
    description: "Merges the pull request at the verified commit.",
    check: async (desk, round) => {
      const { number, state } = await judgedPullRequest(crew, desk, await requireCommitOf(crew, desk, round));
      if (state === "MERGED") return { state: "done", evidence: `pull request #${number} is merged` };
      if (state === "CLOSED") return { state: "waiting", reason: `pull request #${number} passed, and ${CLOSED}` };
      return crew.merge ? { state: "open" } : { state: "waiting", reason: `merging is off tonight; pull request #${number} passed` };
    },
    work: async (desk, round) => {
      if (!crew.merge) throw new Error("merging is off tonight");
      const sha = await requireCommitOf(crew, desk, round);
      const { number } = await judgedPullRequest(crew, desk, sha);
      await mergePullRequest({ ...crew.gh, repo: crew.repo, number, sha });
    },
  };
}
