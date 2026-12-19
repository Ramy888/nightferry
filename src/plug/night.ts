import { once } from "node:events";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOmega, DurableRunController, SqliteDurableRunStore, tool } from "@future-agi/omega-core";
import type { ModelProvider } from "@future-agi/omega-core";
import { z } from "zod";
import { runBackfill } from "../backfill/backfill.ts";
import { openNightLog, type NightLog } from "../night/log.ts";
import { runNight, type Check, type Stage } from "../night/night.ts";
import { databaseUrl, messageOf } from "../rehearsal/db.ts";
import { backfillUrl, DEFAULT_URL, planFor, requireOwnName, withClient } from "./database.ts";

const absolutePath = z.string().refine(isAbsolute, "must be an absolute path");

const argumentsShape = z.strictObject({
  database: z.string(),
  night: z.int().positive(),
  batchSize: z.int().positive(),
  pauseMs: z.int().nonnegative(),
  /** Where Omega's store is kept from one night to the next. */
  folder: absolutePath,
  logFile: absolutePath,
});

/** What the parent sends to the child process over their channel. The database's address goes through the environment instead. */
export type NightArguments = z.infer<typeof argumentsShape>;

export interface PlugNightOptions extends Omit<NightArguments, "database" | "logFile"> {
  url: string;
  log: NightLog;
  backfill?: typeof runBackfill;
}

const UNIT = { id: "event-outbox", title: "Give every event in the outbox an id" };
const STALE_AFTER_MS = 3_000;
const LOCK_TIMEOUT_MS = 10_000;

/** Stands where a model would: it calls the one tool the agent has, then stops. Nothing leaves this process. */
const code: ModelProvider = {
  id: "code",
  supports: ["text"],
  billing: "free",
  generate: async ({ messages, tools }) => {
    const name = tools[0]?.name;
    if (name === undefined || messages.some((message) => message.role === "tool")) return { content: "finished" };
    return { content: "", toolCalls: [{ id: "call-1", name, arguments: {} }] };
  },
};

async function backfillCheck(url: string, id: string): Promise<Check> {
  const { rows } = await withClient(url, (client) =>
    client.query<{ batches: number; rows: string }>(
      "SELECT batches, rows::text FROM nightferry_backfill WHERE id = $1 AND finished_at IS NOT NULL",
      [id],
    ),
  );
  const done = rows[0];
  return done ? { state: "done", evidence: `Postgres has ${done.batches} batches, ${done.rows} rows filled` } : { state: "open" };
}

async function resultCheck(url: string): Promise<Check> {
  const { rowCount } = await withClient(url, (client) => client.query("SELECT 1 FROM plug_checks WHERE missing = 0"));
  return rowCount === 0 ? { state: "open" } : { state: "done", evidence: "no row is without an eventId" };
}

const recordMissing = (url: string, night: number): Promise<unknown> =>
  withClient(url, (client) =>
    client.query(`INSERT INTO plug_checks SELECT $1::int, count(*) FROM event_outbox WHERE "eventId" IS NULL`, [night]),
  );

const stage = (name: string, role: string, check: () => Promise<Check>): Stage => ({
  name,
  role,
  check,
  agent: () => ({ id: name, name: role, instructions: `Call ${name}.`, model: code.id, tools: [name] }),
  input: () => name,
});

/** One night with one unit and two stages. True only when both stages are done. */
export async function plugNight(options: PlugNightOptions): Promise<boolean> {
  const { url, night, batchSize, pauseMs, folder, log, backfill = runBackfill } = options;
  const plan = planFor(batchSize);
  const codeTool = (name: string, description: string, role: string, work: () => Promise<unknown>) =>
    tool({
      name,
      description,
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        try {
          await work();
          return { ok: true };
        } catch (error) {
          // Omega gives a tool's error to the model, and there is none here to repeat it.
          log(role, `${name} failed: ${messageOf(error)}`);
          throw error;
        }
      },
    });
  const fill = () =>
    backfill({
      url: backfillUrl(url, night),
      plan,
      pauseMs,
      lockTimeoutMs: LOCK_TIMEOUT_MS,
      onBatch: ({ batch, fromKey, toKey, rows }) =>
        log("Backfiller", `batch ${batch}: ids ${fromKey} to ${toKey}, ${rows} rows filled`),
    });
  const app = createOmega({
    providers: [code],
    tools: [
      codeTool("backfill", "Fills the missing eventIds in batches.", "Backfiller", fill),
      codeTool("check", "Counts the rows without an eventId.", "Checker", () => recordMissing(url, night)),
    ],
  });
  mkdirSync(folder, { recursive: true });
  const store = await SqliteDurableRunStore.open(join(folder, "runs.sqlite"));
  try {
    const results = await runNight({
      units: [UNIT],
      stages: [
        stage("backfill", "Backfiller", () => backfillCheck(url, plan.id)),
        stage("check", "Checker", () => resultCheck(url)),
      ],
      controller: new DurableRunController({ runtime: app.runtime, store }),
      store,
      log,
      recoverStaleAfterMs: STALE_AFTER_MS,
    });
    return results.length === 1 && results[0]!.state === "done";
  } finally {
    store.close();
  }
}

/** Throws when the message is not the arguments of a night in a database of this test. */
export function readNightArguments(message: unknown): NightArguments {
  const { data, error } = argumentsShape.safeParse(message);
  if (error) {
    const problems = error.issues.map((issue) => [...issue.path, issue.message].join(": "));
    throw new Error(`bad arguments: ${problems.join("; ")}`);
  }
  requireOwnName(data.database);
  return data;
}

/** Runs the night as the whole process. It ends with its parent, so no night is left running with nobody to see it. */
export async function runNightCommand(settings: Pick<PlugNightOptions, "backfill"> = {}): Promise<void> {
  // Also so when the parent went away before this line.
  if (!process.connected) {
    console.error("plug-test night: start this with: npm run plug-test");
    process.exit(1);
  }
  process.once("disconnect", () => process.exit(1));
  try {
    const [message] = await once(process, "message");
    const { database, logFile, ...rest } = readNightArguments(message);
    const url = databaseUrl(process.env.NIGHTFERRY_DATABASE_URL ?? DEFAULT_URL, database);
    const done = await plugNight({ ...rest, ...settings, url, log: openNightLog(logFile, { echo: console.log }) });
    process.exit(done ? 0 : 1);
  } catch (error) {
    console.error(`plug-test night: ${messageOf(error)}`);
    process.exit(1);
  }
}

const started = process.argv[1];
if (started !== undefined && existsSync(started) && realpathSync(started) === fileURLToPath(import.meta.url)) await runNightCommand();
