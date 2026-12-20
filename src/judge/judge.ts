import { join } from "node:path";
import type { Client } from "pg";
import { migrateTo } from "../../target/migrate.ts";
import { quoteIdent, withCopy } from "../rehearsal/copy.ts";
import { close, connect, databaseUrl, defaultSleep, messageOf } from "../rehearsal/db.ts";
import { rehearse } from "../rehearsal/rehearse.ts";
import { startWriters, type WriterStats, type WriteStatement } from "../rehearsal/writers.ts";
import { decide, type AfterMigration, type Answer, type Decision, type RunResult } from "./decide.ts";
import { isLostCode, isLostConnection, sqlstateOf } from "./failures.ts";
import { endMigration, migrationUrl, outlasts } from "./limit.ts";
import { findLostWrites } from "./lost-writes.ts";
import { readSchema, type Schema } from "./schema.ts";
import type { AgreeQuery, Target } from "./target.ts";
import { databaseName, ensureTemplate } from "./template.ts";

export interface JudgeResult extends Decision {
  target: string;
  rows: number;
  runs: RunResult[];
  /** What the original leaves behind without writers; only there when it completed in none of the runs. */
  quietSchema?: Schema;
}

/** The part of the original's result that a rewrite is held against. */
export interface OriginalResult {
  target: string;
  runs: { outcome: { status: "completed" | "failed" }; schema: Schema }[];
  quietSchema?: Schema;
}

export interface JudgeSettings {
  baselineMs?: number;
  /** How long old and new writers run together after the migration. */
  overlapMs?: number;
  /** How long one run of the migrations may take before it is stopped. */
  migrationLimitMs?: number;
  /** Starts the name of every database the judge makes. */
  prefix?: string;
  sleep?: (ms: number) => Promise<void>;
  /** Gets one line per step. */
  report?: (line: string) => void;
}

export interface JudgeOptions extends JudgeSettings {
  target: Target;
  /** The checkout whose migrations are run. Nothing else is taken from it. */
  root: string;
  sha: string;
  adminUrl: string;
  rows?: number;
  /** At most this many: a run that had to be stopped is the last one. */
  runs?: number;
  /** Given when a rewrite is judged; absent for the original itself. */
  original?: OriginalResult;
}

const MIN_ROWS = 1000;
const PAUSE_MS = 5;
const MIGRATION_LIMIT_MS = 5 * 60_000;
const INSERT_INTO = /^insert into "([^"]+)"/i;

const prefixed = (prefix: string, statements: WriteStatement[]): WriteStatement[] =>
  statements.map((statement) => ({ ...statement, name: prefix + statement.name }));

async function withClient<T>(url: string, use: (client: Client) => Promise<T>): Promise<T> {
  const client = await connect(url);
  try {
    return await use(client);
  } finally {
    await close(client);
  }
}

function requireConnection(stats: Record<string, WriterStats>): void {
  for (const { errors } of Object.values(stats)) {
    const lost = Object.keys(errors).find((code) => code === "unknown" || isLostCode(code));
    if (lost !== undefined) throw new Error(`a writer lost its connection to Postgres (${lost}), so nothing can be judged`);
  }
}

async function runTogether(url: string, statements: WriteStatement[], overlapMs: number, sleep: (ms: number) => Promise<void>) {
  const writers = await startWriters({ url, statements, pauseMs: PAUSE_MS, sleep });
  await sleep(overlapMs);
  // However short the overlap was, this waits, up to a limit, until every writer has finished an attempt.
  await writers.settle();
  const stats = await writers.stop();
  requireConnection(stats);
  return stats;
}

async function ask(client: Client, { name, sql }: AgreeQuery): Promise<Answer> {
  try {
    const { rows } = await client.query<Record<string, unknown>>(sql);
    const count = Object.values(rows[0] ?? {})[0];
    if (typeof count !== "number") throw new Error(`the agree query "${name}" did not answer with a number`);
    return { name, count };
  } catch (error) {
    const sqlstate = sqlstateOf(error);
    if (sqlstate === undefined) throw error;
    return { name, sqlstate, message: messageOf(error) };
  }
}

async function countRows(client: Client, table: string): Promise<number | null> {
  try {
    const { rows } = await client.query<{ n: number }>(`SELECT count(*)::float8 AS n FROM public.${quoteIdent(table)}`);
    return rows[0]!.n;
  } catch (error) {
    if (sqlstateOf(error) === undefined) throw error;
    return null;
  }
}

async function countAll(client: Client, tables: string[]): Promise<Record<string, number | null>> {
  const counts: [string, number | null][] = [];
  for (const table of tables) counts.push([table, await countRows(client, table)]);
  return Object.fromEntries(counts);
}

function insertedRows(statements: WriteStatement[], stats: Record<string, WriterStats>): Record<string, number> {
  const inserted: Record<string, number> = {};
  for (const { name, sql } of statements) {
    const table = INSERT_INTO.exec(sql)?.[1];
    if (table !== undefined) inserted[table] = (inserted[table] ?? 0) + (stats[name]?.successes ?? 0);
  }
  return inserted;
}

const hasErrors = (stats: WriterStats | undefined): boolean => Object.keys(stats?.errors ?? {}).length > 0;

interface Template {
  name: string;
  schema: Schema;
  rows: Record<string, number>;
}

async function readTemplate(options: JudgeOptions, rows: number): Promise<Template> {
  const { adminUrl, root, target, prefix } = options;
  const name = await ensureTemplate(adminUrl, root, target, rows, prefix);
  return withClient(databaseUrl(adminUrl, name), async (client) => {
    const schema = await readSchema(client);
    const counted = Object.entries(await countAll(client, Object.keys(schema)));
    return {
      name,
      schema,
      rows: Object.fromEntries(
        counted.map(([table, count]) => {
          if (count === null) throw new Error(`the rows of ${table} could not be counted in the template`);
          return [table, count];
        }),
      ),
    };
  });
}

/** A failure that Postgres did not answer a statement with. */
interface Failure {
  message: string;
  /** Whether the migration was stopped at the limit. */
  stopped: boolean;
}

/** Throws what Postgres answered; returns every other failure of the migration, and undefined when it completed. */
async function runMigrations(options: JudgeOptions, url: string): Promise<Failure | undefined> {
  const { root, target, migrationLimitMs = MIGRATION_LIMIT_MS, sleep = defaultSleep } = options;
  const migration = migrateTo(migrationUrl(url), join(root, target.migrations), "latest");
  if (await outlasts(migration, migrationLimitMs)) {
    // However it ends now is our doing, so it is neither a lost connection nor a success.
    await endMigration(url, migration, sleep);
    return { message: `it was still running after ${migrationLimitMs / 1000} s while the app kept writing, and was stopped`, stopped: true };
  }
  try {
    await migration;
    return undefined;
  } catch (error) {
    if (isLostConnection(error)) throw new Error(`lost the connection to Postgres during the migration: ${messageOf(error)}`);
    if (sqlstateOf(error) !== undefined) throw error;
    return { message: messageOf(error), stopped: false };
  }
}

/** The schema the migrations leave when nothing writes meanwhile; undefined when they fail even then. */
async function readQuietSchema(options: JudgeOptions, template: string): Promise<Schema | undefined> {
  const { adminUrl, prefix = "nf_", target, sha } = options;
  const name = databaseName(prefix, "quiet", target, sha.slice(0, 8));
  return withCopy({ adminUrl, template, name }, async (url) => {
    try {
      if ((await runMigrations(options, url)) !== undefined) return undefined;
    } catch (error) {
      if (sqlstateOf(error) === undefined) throw error;
      return undefined;
    }
    return withClient(url, readSchema);
  });
}

async function runOnce(options: JudgeOptions, template: Template, run: number): Promise<{ result: RunResult; stopped: boolean }> {
  const { target, sha, adminUrl, prefix = "nf_", overlapMs = 3000, baselineMs = 2000, sleep = defaultSleep } = options;
  const together = [...prefixed("old:", target.oldWriters), ...prefixed("new:", target.newWriters)];
  let failure: Failure | undefined;

  // `rehearse` takes an error without an SQLSTATE as its own failure, but a migration that throws one is a bad migration.
  const migrate = async (url: string) => {
    failure = await runMigrations(options, url);
  };

  const measureAfter = async (url: string): Promise<AfterMigration> => {
    const overlap = await runTogether(url, together, overlapMs, sleep);
    return withClient(url, async (client) => {
      // A lock the migration left behind must end up as a reason, not hold the judge for ever.
      await client.query("SET lock_timeout = '30s'");
      const lostWrites = await findLostWrites(client, together.filter(({ name }) => !hasErrors(overlap[name])));
      const agree: Answer[] = [];
      for (const query of target.agree) agree.push(await ask(client, query));
      const rows = await countAll(client, Object.keys(template.rows));
      return { overlap, agree, lostWrites, rows, schema: await readSchema(client) };
    });
  };

  const { rowCheck, outcome, ...measured } = await rehearse({
    adminUrl,
    template: template.name,
    copyName: databaseName(prefix, "run", target, sha.slice(0, 8), run),
    writers: target.oldWriters,
    migrate,
    baselineMs,
    rowCheck: measureAfter,
    pauseMs: PAUSE_MS,
    sleep,
  });
  requireConnection(measured.writers);
  const after = rowCheck as AfterMigration;
  const result: RunResult = {
    ...measured,
    ...after,
    outcome: failure === undefined ? outcome : { status: "failed", message: failure.message },
    inserted: insertedRows([...target.oldWriters, ...together], { ...measured.writers, ...after.overlap }),
  };
  return { result, stopped: failure?.stopped ?? false };
}

function originalSchema({ original, target }: JudgeOptions): Schema | undefined {
  if (original === undefined) return undefined;
  if (original.target !== target.name) throw new Error(`the original's result is for ${original.target}, not for ${target.name}`);
  const completed = original.runs.find(({ outcome }) => outcome.status === "completed");
  const schema = completed?.schema ?? original.quietSchema;
  if (schema === undefined) throw new Error("the original migration never completed, so what a rewrite must deliver is not known");
  return schema;
}

const describeRun = ({ outcome, durationMs, longestBlockedWriteMs, baselineMaxMs, overlap }: RunResult): string => {
  const failing = Object.values(overlap).filter(hasErrors).length;
  return (
    `migration ${outcome.status} in ${Math.round(durationMs)} ms, longest blocked write ${Math.round(longestBlockedWriteMs)} ms ` +
    `(baseline ${Math.round(baselineMaxMs)} ms), ${failing} of ${Object.keys(overlap).length} writers failing afterwards`
  );
};

/** Measures the migrations in `root` on fresh copies and decides. Throws when that could not be done, which is not a verdict. */
export async function judgeMigration(options: JudgeOptions): Promise<JudgeResult> {
  const { target, rows = target.rows, runs = 3, report = () => undefined } = options;
  if (!Number.isInteger(rows) || rows < MIN_ROWS) throw new RangeError(`rows must be a whole number of at least ${MIN_ROWS}`);
  if (!Number.isInteger(runs) || runs < 1) throw new RangeError("runs must be a positive whole number");
  const original = originalSchema(options);
  const template = await readTemplate(options, rows);
  report(`template ${template.name} is ready with ${rows} rows`);
  const results: RunResult[] = [];
  for (let run = 1; run <= runs; run++) {
    const { result, stopped } = await runOnce(options, template, run);
    results.push(result);
    report(`run ${run} of ${runs}: ${describeRun(result)}`);
    if (stopped) {
      report("the migration was stopped at the limit, which settles the verdict, so this was the last run");
      break;
    }
  }
  const decision = decide({ runs: results, before: template.schema, templateRows: template.rows, original });
  report(
    `verdict ${decision.verdict}: ${decision.reasons.length} reasons, ` +
      `blocked ${Math.round(decision.blockedMs)} ms, bound ${Math.round(decision.boundMs)} ms`,
  );
  const result: JudgeResult = { target: target.name, rows, runs: results, ...decision };
  if (original !== undefined || results.some(({ outcome }) => outcome.status === "completed")) return result;
  const quietSchema = await readQuietSchema(options, template.name);
  report(`no run completed; without writers the migration ${quietSchema === undefined ? "failed too" : "completed, and its schema is kept"}`);
  return quietSchema === undefined ? result : { ...result, quietSchema };
}
