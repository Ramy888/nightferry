import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readNightLog } from "../night/log.ts";
import type { LogLine, NightLog } from "../night/log.ts";
import { FIRST_ROUND, runFolder } from "./desk.ts";
import type { Past } from "./desk.ts";
import { gateShape, openEvidence, originalShape, planShape, pullShape, reviewShape, roundShape } from "./evidence.ts";
import type { Evidence, Judged, Plan, Pull } from "./evidence.ts";
import type { Scrub } from "./scrub.ts";

export interface NightPlace {
  repo: string;
  night: string;
  scrub: Scrub;
}

export type UnitState = "ready" | "merged" | "closed" | "safe" | "parked" | "unproven" | "unfinished" | "not begun";

export interface RoundRecord extends Past {
  pull?: Pull;
}

export interface UnitRecord {
  id: string;
  target: string;
  migration: string;
  state: UnitState;
  /** The stage it was parked at, and why. */
  parked?: { stage: string; reason: string };
  plan?: Plan;
  original?: Judged;
  /** Rounds in which a rewrite was asked for, whatever came of them. */
  begun: number;
  /** The rounds with evidence. */
  rounds: RoundRecord[];
}

export interface NightRecord {
  night: string;
  units: UnitRecord[];
  /** The first and the last line; undefined when the night never began. */
  from?: number;
  to?: number;
  /** How it ended; undefined when it was killed or still runs. */
  end?: string;
  /** How often the command was started. */
  starts: number;
  awakeMs: number;
  longestSilenceMs: number;
  kills: number;
  fallbacks: number;
  repeatedCalls: number;
}

const SUPERVISOR = "Supervisor";
const GITHUB = "GitHub";
const BEGINS = "night begins";
const BROKEN_OFF = "night broken off: ";
const OVER = "night over: ";
const LISTED = /^([a-z0-9-]+): on tonight's list: migration (\S+) of target (\S+)$/;
const HANDED = /^round (\d+), handed to Tirion: /;
const PARKED = /^parked at (\w+): (.*)$/;
const TAKEN_UP_AGAIN = /^(?:attempt \d+ handed|sent back) /;
const WAITS = "waiting at merge: ";
export const CLOSED = "was closed without merging it";

export function logBegin(log: NightLog, merge: boolean, units: readonly Pick<UnitRecord, "id" | "migration" | "target">[]): void {
  log(SUPERVISOR, `${BEGINS}: ${units.length} on the list, merging is ${merge ? "on" : "off"}`);
  for (const { id, migration, target } of units) log(SUPERVISOR, `${id}: on tonight's list: migration ${migration} of target ${target}`);
}

export const logBrokenOff = (log: NightLog, why: string): void => log(SUPERVISOR, BROKEN_OFF + why);
export const logRepeatedCall = (log: NightLog, why: string): void => log(GITHUB, `asking again: ${why}`);

interface Start {
  lines: LogLine[];
  end?: string;
}

const isEnd = ({ role, message }: LogLine): boolean => role === SUPERVISOR && (message.startsWith(OVER) || message.startsWith(BROKEN_OFF));

/** What was logged from each start of the command to its end. The Reporter's own lines come after the end and count for nothing. */
function startsOf(lines: readonly LogLine[]): Start[] {
  const starts: Start[] = [];
  for (const line of lines) {
    if (line.role === SUPERVISOR && line.message.startsWith(`${BEGINS}: `)) starts.push({ lines: [] });
    const start = starts.at(-1);
    if (start === undefined || start.end !== undefined) continue;
    start.lines.push(line);
    if (isEnd(line)) start.end = line.message;
  }
  return starts;
}

const lengthOf = ({ lines }: Start): number => lines.at(-1)!.at - lines[0]!.at;
const silences = ({ lines }: Start): number[] => lines.slice(1).map(({ at }, index) => at - lines[index]!.at);

const aboutBase = ({ sha, body: { judged } }: { sha: string; body: { judged: Judged } }, target: string): boolean =>
  judged.sha === sha && judged.target === target;

/** A pass counts only with the judge's own verdict on this commit, measured with as many rows as the original. */
function readRound(evidence: Evidence, target: string, original: Judged | undefined, round: number): RoundRecord[] {
  const found = evidence.find(`round-${round}`, round, roundShape);
  if (found === undefined) return [];
  const { sha, body: tested } = found;
  const { judged } = tested;
  const isAbout = judged?.sha === sha && judged.target === target && judged.rows === original?.rows;
  if ((judged && !isAbout) || (tested.passed && judged?.verdict !== "safe")) return [];
  const about = { sha, round };
  return [
    {
      round,
      sha,
      tested,
      review: evidence.read(`review-${round}`, about, reviewShape),
      gate: evidence.read(`gate-${round}`, about, gateShape),
      pull: evidence.read(`pull-${round}`, about, pullShape),
    },
  ];
}

function isProven({ rounds, begun }: Pick<UnitRecord, "rounds" | "begun">): boolean {
  const last = rounds.at(-1);
  return last?.round === begun && last.tested?.passed === true && last.review?.sentBack === false && last.gate?.verdict === "passed";
}

type Evident = Pick<UnitRecord, "original" | "rounds" | "begun">;

function stateOf(messages: readonly string[], evident: Evident): Pick<UnitRecord, "state" | "parked"> {
  let last: string | undefined;
  for (const message of messages) {
    if (message === "every stage done" || PARKED.test(message) || message.startsWith(WAITS)) last = message;
    else if (TAKEN_UP_AGAIN.test(message)) last = undefined;
  }
  if (last === undefined) return { state: messages.length > 0 ? "unfinished" : "not begun" };
  const [, stage, reason] = PARKED.exec(last) ?? [];
  if (stage !== undefined && reason !== undefined) return { state: "parked", parked: { stage, reason } };
  const waits = last.startsWith(WAITS);
  if (!waits && evident.original?.verdict === "safe") return { state: "safe" };
  if (!isProven(evident)) return { state: "unproven" };
  if (!waits) return { state: "merged" };
  return { state: last.endsWith(CLOSED) ? "closed" : "ready" };
}

function readUnit({ repo, night, scrub }: NightPlace, lines: readonly LogLine[], listed: Pick<UnitRecord, "id" | "target" | "migration">): UnitRecord {
  const { id, target } = listed;
  const evidence = openEvidence({ folder: join(runFolder(repo, night), id), unit: id, scrub });
  const prefix = `${id}: `;
  const own = lines.filter(({ message }) => message.startsWith(prefix) && !LISTED.test(message));
  const asked = own.filter(({ role }) => role === "Rewriter").map(({ message }) => Number(HANDED.exec(message.slice(prefix.length))?.[1] ?? 0));
  const begun = Math.max(0, ...asked);
  const measured = evidence.find("original", FIRST_ROUND, originalShape);
  const original = measured && aboutBase(measured, target) ? measured.body.judged : undefined;
  const numbers = Array.from({ length: begun }, (_, index) => FIRST_ROUND + index);
  const rounds = numbers.flatMap((round) => readRound(evidence, target, original, round));
  const plan = evidence.find("plan", FIRST_ROUND, planShape)?.body;
  const state = stateOf(own.map(({ message }) => message.slice(prefix.length)), { original, rounds, begun });
  return scrub({ ...listed, ...state, plan, original, begun, rounds });
}

function listedIn(lines: readonly LogLine[]): Pick<UnitRecord, "id" | "target" | "migration">[] {
  const units = new Map<string, Pick<UnitRecord, "id" | "target" | "migration">>();
  for (const { role, message } of lines) {
    const [, id, migration, target] = LISTED.exec(message) ?? [];
    if (role === SUPERVISOR && id !== undefined && migration !== undefined && target !== undefined) units.set(id, { id, migration, target });
  }
  return [...units.values()];
}

export const logFile = ({ repo, night }: NightPlace): string => join(runFolder(repo, night), "night.log");

/** The whole night as its log and evidence files tell it. Throws when there is no log. */
export function readNight(place: NightPlace): NightRecord {
  const starts = startsOf(readNightLog(place.scrub(readFileSync(logFile(place), "utf8"))));
  const lines = starts.flatMap((start) => start.lines);
  const count = (wanted: string, start: string): number => lines.filter(({ role, message }) => role === wanted && message.startsWith(start)).length;
  return {
    night: place.night,
    units: listedIn(lines).map((listed) => readUnit(place, lines, listed)),
    from: lines[0]?.at,
    to: lines.at(-1)?.at,
    end: starts.at(-1)?.end,
    starts: starts.length,
    awakeMs: starts.reduce((sum, start) => sum + lengthOf(start), 0),
    longestSilenceMs: Math.max(0, ...starts.flatMap(silences)),
    kills: starts.slice(0, -1).filter(({ end }) => end === undefined).length,
    fallbacks: count("Models", "falling back from "),
    repeatedCalls: count(GITHUB, "asking again: "),
  };
}

const errorsShape = z.record(z.string(), z.number());
const runShape = z.looseObject({
  writerErrors: z.record(z.string(), errorsShape),
  overlap: z.record(z.string(), z.looseObject({ errors: errorsShape })),
});

/** Failed writes of all runs, during the migration and after it; undefined unless every run counted them. */
export function failedWrites(judged: Judged | undefined): number | undefined {
  const runs = z.array(runShape).min(1).safeParse(judged?.runs).data;
  const counts = runs?.flatMap(({ writerErrors, overlap }) => [...Object.values(writerErrors), ...Object.values(overlap).map(({ errors }) => errors)]);
  return counts?.flatMap((errors) => Object.values(errors)).reduce((sum, times) => sum + times, 0);
}
