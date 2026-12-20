import { findingText, sentBackFor } from "./desk.ts";
import type { Judged } from "./evidence.ts";
import { code, inline, link } from "./markdown.ts";
import { failedWrites } from "./record.ts";
import type { NightRecord, RoundRecord, UnitRecord, UnitState } from "./record.ts";
import { ms } from "./report.ts";
import { brief, bullets, clip } from "./text.ts";

export interface Summary {
  text: string;
  model: string;
}

const NOT_MEASURED = "—";
const MAX_REASONS = 5;
const MAX_REMARKS = 10;
const MAX_TEXT = 400;
/** A remark ends with the change it asks for, which must not be what is cut off. */
const MAX_REMARK = 1200;
const SECOND_MS = 1000;
const MINUTE_S = 60;
const HOUR_S = 3600;

const STATES: Record<UnitState, string> = {
  ready: "ready to merge",
  merged: "merged",
  closed: "pull request closed without merging",
  safe: "safe as it was",
  parked: "parked",
  unproven: "not proven",
  unfinished: "not finished",
  "not begun": "not begun",
};

const STAGES: Record<string, string> = {
  scout: "planning the rewrite",
  rehearse: "rehearsing the original",
  rewrite: "rewriting",
  verify: "rehearsing the rewrite",
  review: "the review",
  gate: "SonarQube's quality gate",
  merge: "merging",
};

const branchOf = ({ id }: UnitRecord): string => `night/${id}`;
const nameOf = ({ migration }: UnitRecord): string => `**${inline(migration)}**`;
const quoted = (text: string): string => inline(clip(text, MAX_TEXT));
const remark = (text: string): string => inline(clip(text, MAX_REMARK));
const counted = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;
const pullOf = ({ rounds }: UnitRecord) => rounds.findLast(({ pull }) => pull !== undefined)?.pull;

function pullLink(unit: UnitRecord, text = "pull request "): string | undefined {
  const pull = pullOf(unit);
  return pull && link(`${text}${pull.number}`, pull.url);
}

function upTo(items: readonly string[], shown: number, show = quoted): string[] {
  const rest = items.length - shown;
  return [...items.slice(0, shown).map(show), ...(rest > 0 ? [`and ${rest} more`] : [])];
}

/** The measurement of the last round that was begun; an older one would pass for the state of the branch. */
const lastRound = ({ rounds, begun }: UnitRecord): RoundRecord | undefined => rounds.find(({ round }) => round === begun);
const judgedAfter = (unit: UnitRecord): Judged | undefined => lastRound(unit)?.tested?.judged;

function headline({ units }: NightRecord): string {
  const rehearsed = units.filter(({ original }) => original !== undefined).length;
  if (units.length === 0) return "**No migration was rehearsed.**";
  const count = (state: UnitState): number => units.filter((unit) => unit.state === state).length;
  const be = (n: number): string => `${n} ${n === 1 ? "is" : "are"}`;
  const safe = count("safe");
  const rest = (["merged", "closed", "unproven", "unfinished", "not begun"] as const).filter((state) => count(state) > 0);
  const parts = [
    `${be(count("ready"))} ready to merge`,
    safe === 1 ? "1 was safe as it was" : `${safe} were safe as they were`,
    `${be(count("parked"))} parked`,
    ...rest.map((state) => (state === "closed" ? `${count(state)} had the pull request closed` : `${be(count(state))} ${STATES[state]}`)),
  ];
  return `**${counted(rehearsed, "migration")} of ${units.length} ${rehearsed === 1 ? "was" : "were"} rehearsed: ${parts.join(", ")}.**`;
}

function toSign(unit: UnitRecord): string[] {
  const tested = unit.state === "ready" || unit.state === "merged" ? lastRound(unit)?.tested : undefined;
  return (tested?.contracts ?? []).map(({ file, drops }) => {
    const what = drops.length > 0 ? `It drops: ${upTo(drops, MAX_REMARKS, code).join("; ")}.` : "No DROP was recognised in it, so read what it does.";
    return `Sign the destructive step ${code(file)} on the branch ${code(branchOf(unit))}. ${what} Nothing runs it; that is for a person to do, once no release needs the old shape.`;
  });
}

function needsALook(unit: UnitRecord): string[] {
  const { state, parked } = unit;
  const pull = pullLink(unit);
  if (state === "closed") return [`Decide about ${nameOf(unit)}: ${pull ?? "its pull request"} passed every check and was closed without merging.`];
  if (state === "unproven") return [`Do not merge ${nameOf(unit)} yet: the log says it is through, but the evidence for that is missing or does not fit.`];
  if (parked === undefined) return [];
  const rounds = unit.begun > 0 ? `, after ${counted(unit.begun, "round")}` : "";
  return [`Look at ${nameOf(unit)}, parked at ${STAGES[parked.stage] ?? inline(parked.stage)}${rounds}: ${quoted(parked.reason)}`];
}

function decisions({ units, end }: NightRecord): string {
  const unfinished = units.some(({ state }) => state === "unfinished" || state === "not begun");
  const goOn = unfinished || end === undefined ? ["To go on with the night, give the same `npm run night` command again."] : [];
  const toMerge = units.filter(({ state }) => state === "ready").map((unit) => `Merge ${pullLink(unit) ?? `the pull request of ${code(branchOf(unit))}`}: ${nameOf(unit)}.`);
  const waiting = [...toMerge, ...units.flatMap(toSign), ...units.flatMap(needsALook), ...goOn];
  return waiting.length === 0 ? "Nothing waits for you." : `What waits for you, most urgent first:\n\n${waiting.map((item, index) => `${index + 1}. ${item}`).join("\n")}`;
}

function tableRow(unit: UnitRecord): string {
  const { original } = unit;
  const after = judgedAfter(unit);
  const blocked = (judged: Judged | undefined): string => (judged ? ms(judged.blockedMs) : NOT_MEASURED);
  const failed = (judged: Judged | undefined): string => String(failedWrites(judged) ?? NOT_MEASURED);
  const cells = [
    inline(unit.migration),
    original?.verdict ?? NOT_MEASURED,
    blocked(original),
    blocked(after),
    failed(original),
    failed(after),
    unit.begun === 0 ? NOT_MEASURED : String(unit.begun),
    pullLink(unit, "") ?? NOT_MEASURED,
    STATES[unit.state],
  ];
  return `| ${cells.join(" | ")} |`;
}

const table = ({ units }: NightRecord): string => `| Migration | Verdict before | Longest blocked write before | after | Failed writes before | after | Rounds | Pull request | State |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
${units.map(tableRow).join("\n")}

The longest blocked write is the median of the judge's runs; failed writes are added up over all of them. A migration that the judge stopped at its time limit has fewer runs. A dash means not measured.`;

function outcomeOf(entry: RoundRecord): string {
  const back = sentBackFor(entry);
  if (back) return `Sent back by ${back.by}: ${inline(brief(back.reasons))}`;
  if (entry.gate) return "It passed the re-rehearsal, the review and the quality gate.";
  return entry.review ? "It passed the re-rehearsal and the review; the quality gate gave no verdict." : "It passed the re-rehearsal; it was not reviewed.";
}

function roundLine(unit: UnitRecord, round: number): string {
  const entry = unit.rounds.find((candidate) => candidate.round === round);
  if (entry === undefined) return `Round ${round}: there is no evidence of a tested rewrite.`;
  const { changedFiles = [], rewrite } = entry.tested ?? {};
  const did = rewrite ? ` ${quoted(rewrite.summary)}` : "";
  return `Round ${round} (${code(entry.sha.slice(0, 8))}, ${counted(changedFiles.length, "file")} changed since the start):${did}\n  - ${outcomeOf(entry)}`;
}

function thinkersOf({ plan, rounds }: UnitRecord): string {
  const rewriter = rounds.findLast(({ tested }) => tested?.rewrite)?.tested?.rewrite?.model;
  const reviewer = rounds.findLast(({ review }) => review)?.review?.model;
  const said = [
    ...(plan ? [`Planned by ${inline(plan.model)}.`] : []),
    ...(rewriter ? [`Rewrite directed by ${inline(rewriter)}, written by Tirion.`] : []),
    ...(reviewer ? [`Reviewed by ${inline(reviewer)}.`] : []),
  ];
  return said.length === 0 ? "No model planned or reviewed it." : said.join(" ");
}

function harmOf({ original }: UnitRecord): string {
  if (original === undefined) return "It was not rehearsed.";
  if (original.reasons.length === 0) return `The judge found nothing against it on a copy with ${original.rows} rows.`;
  return `What it did to the running app, on a copy with ${original.rows} rows:\n\n${bullets(upTo(original.reasons, MAX_REASONS))}`;
}

function details(unit: UnitRecord): string {
  const remarks = lastRound(unit)?.review?.findings ?? [];
  const rounds = Array.from({ length: unit.begun }, (_, index) => roundLine(unit, index + 1));
  const parts = [
    `### ${inline(unit.migration)}`,
    harmOf(unit),
    ...(rounds.length > 0 ? [`The rewrite:\n\n${bullets(rounds)}`] : []),
    ...(remarks.length > 0 ? [`The Skeptic's open remarks:\n\n${bullets(upTo(remarks.map(findingText), MAX_REMARKS, remark))}`] : []),
    thinkersOf(unit),
  ];
  return parts.join("\n\n");
}

const timeOf = (at: number): string => `${new Date(at).toISOString().slice(0, 19).replace("T", " ")} UTC`;

function durationOf(milliseconds: number): string {
  const seconds = Math.round(milliseconds / SECOND_MS);
  const minutes = Math.floor((seconds % HOUR_S) / MINUTE_S);
  if (seconds >= HOUR_S) return `${Math.floor(seconds / HOUR_S)} h ${minutes} min`;
  return minutes > 0 ? `${minutes} min ${seconds % MINUTE_S} s` : `${seconds} s`;
}

function theNight(record: NightRecord): string {
  const { from, to, end } = record;
  if (from === undefined || to === undefined) return "The log does not show that the night began.";
  const ended = end === undefined ? `not over; the last line in the log is from ${timeOf(to)}` : `${timeOf(to)}, ${quoted(end)}`;
  return bullets([
    `Begun: ${timeOf(from)}`,
    `Ended: ${ended}`,
    `Awake: ${durationOf(record.awakeMs)}, in ${counted(record.starts, "start")} of the command`,
    `Longest stretch without a log line: ${durationOf(record.longestSilenceMs)}`,
    `Process kills it recovered from: ${record.kills}`,
    `Model fallbacks: ${record.fallbacks}`,
    `Calls to GitHub that had to be repeated: ${record.repeatedCalls}`,
  ]);
}

function judgeAgain(record: NightRecord, unit: UnitRecord): string[] {
  const entry = lastRound(unit);
  const judged = entry?.tested?.judged;
  if (entry === undefined || judged === undefined) return [];
  const place = `.nightferry/check/${unit.id}`;
  const original = `runs/${record.night}/${unit.id}/original.json`;
  const lines = [
    ...(entry.pull ? [`git fetch origin ${branchOf(unit)}`] : []),
    `git worktree add --detach ${place} ${entry.sha}`,
    `node -p 'JSON.stringify(JSON.parse(fs.readFileSync("${original}", "utf8")).judged)' > ${place}-original.json`,
    `node src/judge/main.ts --target ${unit.target} --root ${place} --sha ${entry.sha} --rows ${judged.rows} --original ${place}-original.json --out ${place}-judged.json`,
  ];
  return [`${nameOf(unit)}, round ${entry.round}:\n\n\`\`\`sh\n${lines.join("\n")}\n\`\`\``];
}

function checks(record: NightRecord): string {
  const rewrites = record.units.flatMap((unit) => judgeAgain(record, unit));
  const judging = rewrites.length === 0 ? [] : ["The judge measures each rewrite again, from the top folder of this repository and with `NIGHTFERRY_DATABASE_URL` set:", ...rewrites];
  return [...judging, "The plug test kills a backfill half-way and proves that it goes on where it stopped:\n\n```sh\nnpm run plug-test\n```"].join("\n\n");
}

/** The Morning Report. The same record and summary give the same text. */
export function morningReport(record: NightRecord, summary?: Summary): string {
  const { units, end } = record;
  const parts = [
    `# Morning Report: night ${record.night}`,
    ...(summary ? [`> ${inline(summary.text)}\n>\n> Summary by ${inline(summary.model)}; everything below is computed from the evidence.`] : []),
    ...(end === undefined ? ["**The night is not over.** It was cut off or is still running, and this is how far it got."] : []),
    headline(record),
    decisions(record),
    ...(units.length > 0 ? ["## Every migration", table(record), "## What happened to each", ...units.map(details)] : []),
    "## The night itself",
    theNight(record),
    "## How to check it yourself",
    checks(record),
  ];
  return `${parts.join("\n\n")}\n`;
}
