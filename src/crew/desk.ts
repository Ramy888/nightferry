import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Target } from "../judge/target.ts";
import type { NightLog } from "../night/log.ts";
import type { GateOptions } from "../sonar/gate.ts";
import { gateShape, openEvidence, originalShape, reviewShape, roundShape } from "./evidence.ts";
import type { Evidence, Gate, Judged, Review, Round } from "./evidence.ts";
import type { CrewModel } from "./models.ts";
import { findCommit, openWorktree, resolveBase } from "./repo.ts";
import type { GhTools, GitTools } from "./repo.ts";
import type { Scrub } from "./scrub.ts";
import type { OrphanOptions, TirionOptions } from "./tirion.ts";

export interface CrewOptions {
  night: string;
  /** The checkout the night is run from. */
  repo: string;
  targets: ReadonlyMap<string, Target>;
  /** Where the units' branches start. */
  base: string;
  /** Rows in the rehearsed copy; the target's own number when absent. */
  rows?: number;
  merge: boolean;
  projectKey: string;
  log: NightLog;
  scrub: Scrub;
  model: CrewModel;
  tableSizes: (target: Target, worktree: string) => Promise<Record<string, number>>;
  /** Added to the environment of Tirion, the tests and the judge, which never holds a secret. */
  childEnv: NodeJS.ProcessEnv;
  /** The judge's program and its first arguments. */
  judge: readonly [string, ...string[]];
  git: GitTools;
  gh: GhTools;
  tirion?: Pick<TirionOptions, "command" | "resumes" | "resumeWaitMs" | "allowNetwork">;
  orphan?: Partial<Pick<OrphanOptions, "pollMs" | "sleep">>;
  gate?: Partial<Pick<GateOptions, "timeoutMs" | "pollMs" | "fetch" | "sleep" | "now">>;
}

/** Everything about one unit that its stages share. */
export interface Desk {
  unit: string;
  target: Target;
  worktree: string;
  /** The commit the unit's branch was cut from. */
  base: string;
  /** Private files of this unit. */
  files: string;
  evidence: Evidence;
  /** Like `evidence`, but never published. */
  notes: Evidence;
}

/** The plan and the original's measurement are made once and belong to the first round. */
export const FIRST_ROUND = 1;

export const NIGHT = /^[a-z0-9]{1,12}$/;

export const nightFolder = (repo: string, night: string): string => join(repo, ".nightferry", "nights", night);
export const runFolder = (repo: string, night: string): string => join(repo, "runs", night);
export const unitId = (night: string, target: string): string => `${night}-${target}`;

function recordedBase(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The base is settled once: main moves on during a night, and after a merge it holds the unit's own work. */
async function settleBase(crew: CrewOptions, files: string): Promise<string> {
  const file = join(files, "base");
  const recorded = recordedBase(file);
  if (recorded !== undefined) return recorded;
  const base = await resolveBase({ ...crew.gh, ...crew.git, repo: crew.repo, base: crew.base });
  mkdirSync(files, { recursive: true });
  writeFileSync(`${file}.tmp`, base);
  renameSync(`${file}.tmp`, file);
  return base;
}

async function openDesk(crew: CrewOptions, unit: string): Promise<Desk> {
  const target = [...crew.targets.values()].find(({ name }) => unitId(crew.night, name) === unit);
  if (target === undefined) throw new Error(`there is no target for ${unit}`);
  const folder = nightFolder(crew.repo, crew.night);
  const files = join(folder, "units", unit);
  const base = await settleBase(crew, files);
  const worktree = await openWorktree({ ...crew.git, repo: crew.repo, root: join(folder, "worktrees"), unit, base });
  const evidenceIn = (place: string) => openEvidence({ folder: place, unit, scrub: crew.scrub });
  return { unit, target, worktree, base, files, evidence: evidenceIn(join(runFolder(crew.repo, crew.night), unit)), notes: evidenceIn(files) };
}

/** Opens each unit's desk once per process; one that failed to open is tried again the next time. */
export function desksOf(crew: CrewOptions): (unit: string) => Promise<Desk> {
  const open = new Map<string, Desk>();
  return async (unit) => {
    const desk = open.get(unit) ?? (await openDesk(crew, unit));
    open.set(unit, desk);
    return desk;
  };
}

export const commitOf = (crew: CrewOptions, desk: Desk, round: number): Promise<string | undefined> =>
  findCommit({ ...crew.git, repo: crew.repo, unit: desk.unit, round });

export async function requireCommitOf(crew: CrewOptions, desk: Desk, round: number): Promise<string> {
  const sha = await commitOf(crew, desk, round);
  if (sha === undefined) throw new Error(`there is no commit of ${desk.unit} for round ${round}`);
  return sha;
}

/** A result counts only for this target and commit, measured with as many rows as tonight's. */
export const isAbout = (judged: Judged, crew: CrewOptions, desk: Desk, sha: string): boolean =>
  judged.sha === sha && judged.target === desk.target.name && judged.rows === (crew.rows ?? desk.target.rows);

export function originalOf(crew: CrewOptions, desk: Desk): Judged | undefined {
  const judged = desk.evidence.read("original", { sha: desk.base, round: FIRST_ROUND }, originalShape)?.judged;
  return judged && isAbout(judged, crew, desk, desk.base) ? judged : undefined;
}

export function requireOriginal(crew: CrewOptions, desk: Desk): Judged {
  const original = originalOf(crew, desk);
  if (original === undefined) throw new Error("the original migration has not been measured");
  return original;
}

export function roundOf(crew: CrewOptions, desk: Desk, sha: string, round: number): Round | undefined {
  const found = desk.evidence.read(`round-${round}`, { sha, round }, roundShape);
  if (found?.passed && !(found.judged?.verdict === "safe" && isAbout(found.judged, crew, desk, sha))) return undefined;
  return found;
}

export interface Past {
  round: number;
  sha: string;
  tested?: Round;
  review?: Review;
  gate?: Gate;
}

/** What the evidence says about the rounds up to and including `last`. */
export async function historyOf(crew: CrewOptions, desk: Desk, last: number): Promise<Past[]> {
  const past: Past[] = [];
  for (let round = FIRST_ROUND; round <= last; round += 1) {
    const sha = await commitOf(crew, desk, round);
    if (sha === undefined) continue;
    past.push({
      round,
      sha,
      tested: roundOf(crew, desk, sha, round),
      review: desk.evidence.read(`review-${round}`, { sha, round }, reviewShape),
      gate: desk.evidence.read(`gate-${round}`, { sha, round }, gateShape),
    });
  }
  return past;
}

export const findingText = ({ file, quote, problem, change }: Review["findings"][number]): string =>
  `${file}, at "${quote.trim()}": ${problem}${change === undefined ? "" : ` (change: ${change})`}`;

/** Why a round was sent back, by whom; undefined when it was not. */
export function sentBackFor({ tested, review, gate }: Past): { by: string; reasons: string[] } | undefined {
  if (tested && !tested.passed) return { by: "the re-rehearsal", reasons: tested.reasons };
  if (review?.sentBack) return { by: "the review", reasons: review.findings.map(findingText) };
  if (gate?.verdict === "failed") return { by: "SonarQube's quality gate", reasons: [...gate.conditions, ...gate.issues] };
  return undefined;
}
