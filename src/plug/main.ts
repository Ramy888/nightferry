import { spawn } from "node:child_process";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Client } from "pg";
import { outboxWriters } from "../../target/event-outbox/writers.ts";
import { openNightLog, type NightLog } from "../night/log.ts";
import { close, connect, databaseUrl, defaultSleep, errorCode, messageOf } from "../rehearsal/db.ts";
import { startWriters } from "../rehearsal/writers.ts";
import {
  DEFAULT_DATABASE,
  DEFAULT_URL,
  dropDatabase,
  GATE_LOCK,
  readSeeded,
  requireOwnName,
  seedDatabase,
  withClient,
  type Seeded,
} from "./database.ts";
import type { NightArguments } from "./night.ts";
import { prove, readEvidence } from "./proof.ts";

export interface CommandSettings {
  /** The program that runs one night. */
  nightScript?: string;
  /** Where logs and Omega's store go. */
  folder?: string;
  now?: () => Date;
  print?: (line: string) => void;
  printError?: (line: string) => void;
  signal?: AbortSignal;
}

interface Arguments {
  rows: number | undefined;
  pauseMs: number;
  byHand: boolean;
  reset: boolean;
  keep: boolean;
  database: string;
}

interface Session extends Arguments {
  admin: Client;
  adminUrl: string;
  url: string;
  log: NightLog;
  logFile: string;
  /** Holds a folder of Omega's store for each database. */
  states: string;
  nightScript: string;
  signal: AbortSignal | undefined;
}

interface Night {
  pid: number | undefined;
  ended: Promise<string>;
  /** Undefined while it runs. */
  outcome(): string | undefined;
  kill(): void;
}

const DEFAULT_ROWS = 200_000;
const MIN_ROWS = 100;
const MAX_ROWS = 5_000_000;
const PAUSE_MS = 20;
const BY_HAND_PAUSE_MS = 1_000;
const MAX_PAUSE_MS = 60_000;
const WRITER_PAUSE_MS = 10;
const POLL_MS = 10;
const GATE_WAIT_MS = 120_000;
const SESSION_END_WAIT_MS = 30_000;
const NIGHT_SCRIPT = fileURLToPath(new URL("./night.ts", import.meta.url));
const NO_ANSWER = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENOTFOUND", "57P03"]);

function wholeNumber(text: string | undefined, name: string, min: number, max: number): number | undefined {
  if (text === undefined) return undefined;
  const value = /^\d{1,9}$/.test(text) ? Number(text) : Number.NaN;
  if (!(value >= min && value <= max)) throw new Error(`--${name} must be a whole number from ${min} to ${max}`);
  return value;
}

function readArguments(args: string[]): Arguments {
  const text = { type: "string" } as const;
  const flag = { type: "boolean", default: false } as const;
  const { values } = parseArgs({
    args,
    options: { rows: text, pause: text, database: text, "by-hand": flag, reset: flag, keep: flag },
  });
  const byHand = values["by-hand"];
  return {
    rows: wholeNumber(values.rows, "rows", MIN_ROWS, MAX_ROWS),
    pauseMs: wholeNumber(values.pause, "pause", 0, MAX_PAUSE_MS) ?? (byHand ? BY_HAND_PAUSE_MS : PAUSE_MS),
    byHand,
    reset: values.reset,
    keep: values.keep,
    database: requireOwnName(values.database ?? DEFAULT_DATABASE),
  };
}

async function connectOrHint(url: string): Promise<Client> {
  try {
    return await connect(url);
  } catch (error) {
    const silent = NO_ANSWER.has(errorCode(error) ?? "") || messageOf(error).startsWith("Connection terminated");
    if (!silent) throw error;
    throw new Error(`no Postgres answers at ${new URL(url).host}; start one with: docker compose up -d --wait`, { cause: error });
  }
}

async function waitUntil(what: string, timeoutMs: number, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await defaultSleep(POLL_MS);
  }
}

/** Where Omega's store for the database is. Named after Postgres's number for it, so that no argument decides a path. */
async function stateFolder(s: Session): Promise<string | undefined> {
  const { rows } = await s.admin.query<{ oid: number }>("SELECT oid FROM pg_database WHERE datname = $1", [s.database]);
  return rows[0] && join(s.states, String(Number(rows[0].oid)));
}

async function removeState(s: Session): Promise<void> {
  const folder = await stateFolder(s);
  if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
}

/** A seeded database whose night is not over yet. Only a night pulled by hand is continued by a later command. */
async function unfinished(s: Session): Promise<Seeded | undefined> {
  if (!s.byHand || s.reset) return undefined;
  const seeded = await readSeeded(s.admin, s.adminUrl, s.database);
  if (seeded === undefined) return undefined;
  const { rows } = await withClient(s.url, (client) =>
    client.query<{ ended: string | null }>("SELECT ended FROM plug_nights ORDER BY night DESC LIMIT 1"),
  );
  if (rows[0]?.ended === "finished") return undefined;
  if (s.rows !== undefined && s.rows !== seeded.rows) {
    throw new Error(`the night that was cut off has ${seeded.rows} rows; leave out --rows to continue it, or add --reset to start over`);
  }
  return seeded;
}

async function prepare(s: Session): Promise<Seeded> {
  const found = await unfinished(s);
  if (found !== undefined) {
    s.log("Plug", `continuing the night in ${s.database} that is not over yet`);
    return found;
  }
  const rows = s.rows ?? DEFAULT_ROWS;
  s.log("Plug", `seeding ${s.database} with ${rows} rows`);
  await removeState(s);
  const seeded = await seedDatabase(s.admin, s.adminUrl, s.database, rows);
  // Another Postgres may have used the new number before.
  await removeState(s);
  s.log("Plug", `${seeded.missing} of ${seeded.rows} rows have no eventId; the backfill takes ${seeded.batchSize} ids at a time`);
  return seeded;
}

/** Starts the app's writers and returns what stops them. Their record says it is finished only once they have stopped. */
async function startApp(s: Session): Promise<() => Promise<void>> {
  const { rows } = await withClient(s.url, (client) =>
    client.query<{ session: number }>(
      "INSERT INTO plug_writers SELECT count(*) + 1, 0, 0, '', false FROM plug_writers RETURNING session",
    ),
  );
  const writers = await startWriters({ url: s.url, statements: outboxWriters, pauseMs: WRITER_PAUSE_MS });
  return async () => {
    const stats = Object.values(await writers.stop());
    const errors = stats.flatMap((stat) => Object.entries(stat.errors));
    const attempts = stats.reduce((sum, stat) => sum + stat.attempts, 0);
    const failed = errors.reduce((sum, [, count]) => sum + count, 0);
    const codes = [...new Set(errors.map(([code]) => code))].join(", ");
    await withClient(s.url, (client) =>
      client.query("UPDATE plug_writers SET attempts = $2, errors = $3, codes = $4, finished = true WHERE session = $1", [
        rows[0]!.session,
        attempts,
        failed,
        codes,
      ]),
    );
  };
}

function describeEnd(exitCode: number | null, signal: NodeJS.Signals | null): string {
  if (signal !== null) return signal;
  return exitCode === 0 ? "finished" : `exit ${exitCode}`;
}

async function startNight(s: Session, seeded: Seeded): Promise<Night> {
  s.signal?.throwIfAborted();
  const folder = await stateFolder(s);
  if (folder === undefined) throw new Error(`${s.database} is gone`);
  const { rows } = await withClient(s.url, (client) =>
    client.query<{ night: number }>("INSERT INTO plug_nights SELECT count(*) + 1 FROM plug_nights RETURNING night"),
  );
  const night = rows[0]!.night;
  const options: NightArguments = {
    database: s.database,
    night,
    batchSize: seeded.batchSize,
    pauseMs: s.pauseMs,
    folder,
    logFile: s.logFile,
  };
  const child = spawn(process.execPath, [s.nightScript], {
    env: { ...process.env, NIGHTFERRY_DATABASE_URL: s.adminUrl, OMEGA_TELEMETRY: "0", DO_NOT_TRACK: "1" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  // The child writes the log file itself; here its lines are only shown.
  child.stdout?.on("data", (chunk: Buffer) => process.stdout.write(chunk));
  child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
  let outcome: string | undefined;
  const exited = new Promise<string>((done) => {
    child.once("error", (error) => done(`not started: ${error.message}`));
    // Not "exit": its last lines may still be on their way then.
    child.once("close", (exitCode, signal) => done(describeEnd(exitCode, signal)));
  });
  const ended = exited.then(async (how) => {
    outcome = how;
    await withClient(s.url, (client) => client.query("UPDATE plug_nights SET ended = $2 WHERE night = $1", [night, how]));
    return how;
  });
  ended.catch(() => undefined);
  // A child that cannot be told what to do must not run on; how it ended is then reported like any other end.
  child.send(options, (error) => {
    if (error) child.kill();
  });
  s.signal?.addEventListener("abort", () => child.kill(), { once: true });
  s.log("Plug", `night ${night} runs as process ${child.pid}`);
  return { pid: child.pid, ended, outcome: () => outcome, kill: () => void child.kill("SIGKILL") };
}

async function showPostgres(s: Session): Promise<void> {
  const { rows } = await withClient(s.url, (client) =>
    client.query<{ batches: number; last_key: string | null; rows: string; beyond: string }>(
      `SELECT batches, last_key, rows::text,
              (SELECT count(*) FROM plug_writes WHERE row_id > coalesce(last_key::bigint, 0))::text AS beyond
       FROM nightferry_backfill`,
    ),
  );
  const progress = rows[0];
  if (progress === undefined) {
    s.log("Plug", "Postgres has no batch yet");
    return;
  }
  const { batches, last_key: lastKey, rows: filled, beyond } = progress;
  s.log("Plug", `Postgres has ${batches} committed batches, up to id ${lastKey ?? "none"}, ${filled} rows filled, and ${beyond} rows of any batch after that`);
}

/** Waits until the night's UPDATE is held at the gate and returns the Postgres session that runs it. */
async function waitAtGate(holder: Client, night: Night): Promise<number> {
  let session: number | undefined;
  await waitUntil("the batch in which to pull the plug", GATE_WAIT_MS, async () => {
    if (night.outcome() !== undefined) throw new Error(`the night ended (${night.outcome()}) before the plug was pulled`);
    const { rows } = await holder.query<{ pid: number }>(
      `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = $1::bigint::oid
         AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      [GATE_LOCK],
    );
    session = rows[0]?.pid;
    return session !== undefined;
  });
  return session!;
}

async function pullThePlug(s: Session, seeded: Seeded): Promise<void> {
  await withClient(s.url, async (holder) => {
    await holder.query("SELECT pg_advisory_lock($1)", [GATE_LOCK]);
    const night = await startNight(s, seeded);
    try {
      const session = await waitAtGate(holder, night);
      night.kill();
      const how = await night.ended;
      s.log("Plug", `kill -9 ${night.pid}: batch ${seeded.gateBatch} was in the middle of its UPDATE, not committed (${how})`);
      await holder.query("SELECT pg_advisory_unlock($1)", [GATE_LOCK]);
      await waitUntil("Postgres to end the killed session", SESSION_END_WAIT_MS, async () => {
        const { rowCount } = await holder.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [session]);
        return rowCount === 0;
      });
    } finally {
      night.kill();
      await night.ended;
    }
  });
  await showPostgres(s);
}

async function automatic(s: Session, seeded: Seeded): Promise<boolean> {
  await pullThePlug(s, seeded);
  s.log("Plug", "starting the same night again");
  await (await startNight(s, seeded)).ended;
  return true;
}

/** False when the night was cut off, so that there is more to do before anything is proved. */
async function byHand(s: Session, seeded: Seeded): Promise<boolean> {
  const night = await startNight(s, seeded);
  s.log("Plug", `pull the plug whenever you like, from another terminal:  kill -9 ${night.pid}`);
  const how = await night.ended;
  if (how === "finished" || how.startsWith("exit")) return true;
  s.log("Plug", `the night was cut off (${how})`);
  await showPostgres(s);
  s.log("Plug", "run the same command again to continue and get the proof");
  return false;
}

async function runNights(s: Session, seeded: Seeded): Promise<boolean> {
  const stopApp = await startApp(s);
  try {
    return s.byHand ? await byHand(s, seeded) : await automatic(s, seeded);
  } finally {
    await stopApp();
  }
}

async function showProof(s: Session): Promise<boolean> {
  const claims = prove(await withClient(s.url, readEvidence));
  for (const { name, value, holds, sql } of claims) {
    s.log("Proof", `${holds ? "ok  " : "FAIL"}  ${name}: ${value}`);
    s.log("Proof", `        ${sql}`);
  }
  const broken = claims.filter((claim) => !claim.holds).map((claim) => claim.name);
  s.log("Proof", broken.length === 0 ? "the work survived kill -9" : `NOT proved: ${broken.join("; ")}`);
  return broken.length === 0;
}

async function runSession(s: Session): Promise<number> {
  const { rows } = await s.admin.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [s.database]);
  if (!rows[0]?.ok) throw new Error(`another plug-test is using ${s.database}`);
  let over = !s.byHand;
  try {
    const seeded = await prepare(s);
    over = await runNights(s, seeded);
    return over && (await showProof(s)) ? 0 : 1;
  } finally {
    if (over && !s.keep) {
      await removeState(s);
      await dropDatabase(s.admin, s.database);
    } else {
      s.log("Plug", `${s.database} is kept`);
    }
  }
}

/** Returns the exit code: 0 only when every claim of the proof holds. */
export async function main(args: string[], env: NodeJS.ProcessEnv, settings: CommandSettings = {}): Promise<number> {
  const { now = () => new Date(), print = console.log, printError = console.error } = settings;
  let admin: Client | undefined;
  try {
    const options = readArguments(args);
    const adminUrl = env.NIGHTFERRY_DATABASE_URL || DEFAULT_URL;
    admin = await connectOrHint(adminUrl);
    const folder = resolve(settings.folder ?? join("runs", "plug"));
    const logFile = join(folder, `${now().toISOString().slice(0, 19).replaceAll(":", "-")}Z.log`);
    const code = await runSession({
      ...options,
      admin,
      adminUrl,
      url: databaseUrl(adminUrl, options.database),
      log: openNightLog(logFile, { now, echo: print }),
      logFile,
      states: join(folder, "state"),
      nightScript: settings.nightScript ?? NIGHT_SCRIPT,
      signal: settings.signal,
    });
    print(`log: ${logFile}`);
    return code;
  } catch (error) {
    printError(`plug-test: ${messageOf(error).replaceAll(/\s+/g, " ")}`);
    return 1;
  } finally {
    if (admin) await close(admin);
  }
}

/** Runs `main` as the whole process. Ctrl+C ends the night, and the writers still get to record what they did. */
export async function runCommand(settings: CommandSettings = {}): Promise<void> {
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => stop.abort(new Error(`stopped by ${signal}`)));
  }
  process.exitCode = 1;
  process.exitCode = await main(process.argv.slice(2), process.env, { ...settings, signal: stop.signal });
}

const started = process.argv[1];
if (started !== undefined && existsSync(started) && realpathSync(started) === fileURLToPath(import.meta.url)) await runCommand();
