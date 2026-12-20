import type { RehearsalResult } from "../rehearsal/rehearse.ts";
import type { WriterStats } from "../rehearsal/writers.ts";
import { compareSchemas, type Schema } from "./schema.ts";

export type Answer = { name: string; count: number } | { name: string; sqlstate: string; message: string };

/** What is read from the copy once the migration is over. */
export interface AfterMigration {
  /** Old and new writers running together, named `old:` and `new:`. */
  overlap: Record<string, WriterStats>;
  agree: Answer[];
  /** Writes that raised no error and yet did not store what they sent. */
  lostWrites: string[];
  /** Rows per table of the template; null when the table could not be counted. */
  rows: Record<string, number | null>;
  schema: Schema;
}

export interface RunResult extends Omit<RehearsalResult, "outcome" | "rowCheck">, AfterMigration {
  /** A migration that failed outside SQL, or was stopped at the limit, has no SQLSTATE. */
  outcome: { status: "completed" } | { status: "failed"; sqlstate?: string; message: string };
  /** Rows the writers are known to have added per table. */
  inserted: Record<string, number>;
}

export interface Evidence {
  runs: RunResult[];
  before: Schema;
  templateRows: Record<string, number>;
  /** What the original migration leaves behind; absent when the original itself is judged. */
  original?: Schema;
}

export interface Decision {
  blockedMs: number;
  boundMs: number;
  missing: string[];
  loosened: string[];
  destroyed: string[];
  verdict: "safe" | "hurts";
  reasons: string[];
}

const MIN_BOUND_MS = 250;

const SQLSTATES: Record<string, string> = {
  "22001": "value too long",
  "23502": "not-null violation",
  "23503": "foreign key violation",
  "23505": "unique violation",
  "23514": "check violation",
  "40P01": "deadlock detected",
  "428C9": "write to a generated column",
  "42703": "undefined column",
  "42804": "datatype mismatch",
  "42883": "undefined function",
  "42P01": "undefined table",
  "42P10": "no unique index for ON CONFLICT",
  "55P03": "lock not available",
  "57014": "query canceled",
  P0001: "raised by a trigger or function",
  unfinished: "still blocked when the judge stopped waiting",
};

export const explain = (code: string): string => (SQLSTATES[code] === undefined ? code : `${code} (${SQLSTATES[code]})`);
const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;
const unique = (items: string[]): string[] => [...new Set(items)];

export const writerName = (name: string): string =>
  name.startsWith("new:") ? `${name.slice(4)} of the next release` : name.replace(/^old:/, "");

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function failedMigrations(runs: RunResult[]): string[] {
  return runs.flatMap(({ outcome }) => {
    if (outcome.status === "completed") return [];
    const code = outcome.sqlstate === undefined ? "" : ` with ${explain(outcome.sqlstate)}`;
    return [`the migration failed${code}: ${outcome.message}`];
  });
}

/** One sentence per writer and SQLSTATE, with the failures of all runs added up. */
function writerFailures(errorsPerRun: Record<string, Record<string, number>>[], when: string): string[] {
  const totals = new Map<string, { name: string; code: string; times: number }>();
  for (const [name, errors] of errorsPerRun.flatMap((errors) => Object.entries(errors))) {
    for (const [code, times] of Object.entries(errors)) {
      const key = JSON.stringify([name, code]);
      totals.set(key, { name, code, times: (totals.get(key)?.times ?? 0) + times });
    }
  }
  return [...totals.values()].map(
    ({ name, code, times }) => `${writerName(name)} failed ${count(times, "time")} with ${explain(code)} ${when}`,
  );
}

const overlapErrors = ({ overlap }: RunResult): Record<string, Record<string, number>> =>
  Object.fromEntries(Object.entries(overlap).map(([name, { errors }]) => [name, errors]));

/** No attempt says nothing about the migration, neither for it nor against it. */
function requireAttempts(stats: Record<string, WriterStats>, when: string): void {
  for (const [name, { attempts }] of Object.entries(stats)) {
    if (attempts === 0) throw new Error(`${writerName(name)} made no attempt ${when}, so nothing was measured`);
  }
}

function silentWriters({ overlap }: RunResult): string[] {
  const writers = Object.entries(overlap);
  if (writers.length === 0) return ["no writer ran after the migration"];
  return writers
    .filter(([, { successes, errors }]) => successes === 0 && Object.keys(errors).length === 0)
    .map(([name]) => `${writerName(name)} never succeeded while both releases ran together`);
}

function disagreements({ agree }: RunResult): string[] {
  if (agree.length === 0) return ["nothing checked that the two releases agree"];
  return agree.flatMap((answer) => {
    if ("sqlstate" in answer) return [`"${answer.name}" could not be checked: ${explain(answer.sqlstate)}, ${answer.message}`];
    return answer.count === 0 ? [] : [`"${answer.name}" does not hold for ${count(answer.count, "row")}`];
  });
}

function lostRows({ rows, inserted }: RunResult, templateRows: Record<string, number>): string[] {
  return Object.entries(templateRows).flatMap(([table, had]) => {
    const has = rows[table] ?? null;
    if (has === null) return [`the rows of ${table} could not be counted`];
    const added = inserted[table] ?? 0;
    if (has >= had + added) return [];
    return [
      `${table} lost ${count(had + added - has, "row")}: it has ${has}, and should have at least ${had} from before plus ${added} the writers added`,
    ];
  });
}

function blockedTooLong(runs: RunResult[], blockedMs: number, boundMs: number): string[] {
  if (blockedMs <= boundMs) return [];
  const writers = runs.flatMap((run) => Object.entries(run.writers)).sort(([, a], [, b]) => b.maxMs - a.maxMs);
  const locks = unique(runs.flatMap((run) => Object.entries(run.locks).map(([table, { mode }]) => `${table} (${mode})`)));
  const waited = locks.length === 0 ? "" : `; writes waited on ${locks.join(", ")}`;
  return [
    `${writers[0]?.[0] ?? "a writer"} was blocked for ${Math.round(blockedMs)} ms (median of ${count(runs.length, "run")}), ` +
      `over the bound of ${Math.round(boundMs)} ms${waited}`,
  ];
}

/** Turns the measurements into a verdict: safe only when no run gives a reason against it. */
export function decide({ runs, before, templateRows, original }: Evidence): Decision {
  if (runs.length === 0) throw new RangeError("nothing was measured, so there is nothing to decide");
  for (const { writers, overlap } of runs) {
    requireAttempts(writers, "while the migration ran");
    requireAttempts(overlap, "while both releases ran together");
  }
  const compared = runs.map(({ schema }) => compareSchemas({ before, original: original ?? schema, rewritten: schema }));
  const missing = unique(compared.flatMap((differences) => differences.missing));
  const loosened = unique(compared.flatMap((differences) => differences.loosened));
  const destroyed = unique(compared.flatMap((differences) => differences.destroyed));
  const blockedMs = median(runs.map((run) => run.longestBlockedWriteMs));
  const boundMs = Math.max(MIN_BOUND_MS, 3 * median(runs.map((run) => run.baselineMaxMs)));
  const reasons = unique([
    ...failedMigrations(runs),
    ...writerFailures(runs.map((run) => run.writerErrors), "while the migration ran"),
    ...writerFailures(runs.map(overlapErrors), "after the migration"),
    ...runs.flatMap(silentWriters),
    ...runs.flatMap(disagreements),
    ...runs.flatMap((run) => run.lostWrites),
    ...runs.flatMap((run) => lostRows(run, templateRows)),
    ...missing.map((sentence) => `missing: ${sentence}`),
    ...loosened.map((sentence) => `loosened: ${sentence}`),
    ...destroyed.map((sentence) => `destroyed: ${sentence}; this needs a person's signature`),
    ...blockedTooLong(runs, blockedMs, boundMs),
  ]);
  return { blockedMs, boundMs, missing, loosened, destroyed, verdict: reasons.length === 0 ? "safe" : "hurts", reasons };
}
