import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { SqliteDurableRunStore } from "@future-agi/omega-core";
import { targets as ownTargets } from "../../target/targets.ts";
import type { Target } from "../judge/target.ts";
import { openNightLog } from "../night/log.ts";
import type { NightLog } from "../night/log.ts";
import { runNight } from "../night/night.ts";
import type { NightOptions } from "../night/night.ts";
import { withoutSecrets } from "./child-env.ts";
import { NIGHT, nightFolder, runFolder, unitId } from "./desk.ts";
import type { CrewOptions } from "./desk.ts";
import { createCrewModel } from "./models.ts";
import type { CrewModel } from "./models.ts";
import { preflight } from "./preflight.ts";
import { logBegin, logBrokenOff, logRepeatedCall } from "./record.ts";
import { askForSummary, REPORTER, writeReport } from "./reporter.ts";
import { createScrub } from "./scrub.ts";
import type { Scrub } from "./scrub.ts";
import { createCrew } from "./stages.ts";
import { tableSizes } from "./table-sizes.ts";
import { messageOf } from "./text.ts";

export const OWN_REPO = fileURLToPath(new URL("../../", import.meta.url));
const USAGE = "npm run night -- --night d21 --targets certificates,event-outbox [--merge] [--base <ref>] [--rows N]";
const ROWS = /^[1-9]\d{3,9}$/;
const PROJECT_KEY = "sonar.projectKey=";
const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
/** git and gh are the only children that may see GitHub's token. */
const GITHUB_TOKENS = ["GH_TOKEN", "GITHUB_TOKEN"];

export interface NightArguments {
  night: string;
  targets: string[];
  merge: boolean;
  base: string;
  rows?: number;
}

/** What a test replaces; a real night sets none of it. */
export interface NightSettings extends Partial<Pick<CrewOptions, "judge" | "tirion" | "git" | "gh" | "gate" | "tableSizes" | "orphan">> {
  repo?: string;
  targets?: ReadonlyMap<string, Target>;
  model?: (log: NightLog) => CrewModel;
  echo?: (line: string) => void;
  printError?: (line: string) => void;
  signal?: AbortSignal;
  check?: typeof preflight;
  summaryTimeoutMs?: number;
  timing?: Pick<NightOptions, "recoverStaleAfterMs" | "maxAttempts" | "maxRounds">;
}

export function readArguments(args: readonly string[], known: ReadonlyMap<string, Target>): NightArguments {
  const text = { type: "string" } as const;
  const { values } = parseArgs({ args: [...args], options: { night: text, targets: text, base: text, rows: text, merge: { type: "boolean" } } });
  const { night = "", base = "origin/main", rows, merge = false } = values;
  if (!NIGHT.test(night)) throw new Error(`--night must be 1 to 12 of a-z and 0-9\n${USAGE}`);
  const targets = [...new Set((values.targets ?? "").split(",").map((name) => name.trim()).filter(Boolean))];
  if (targets.length === 0) throw new Error(`--targets is needed\n${USAGE}`);
  const unknown = targets.filter((name) => !known.has(name));
  if (unknown.length > 0) throw new Error(`no target named ${unknown.join(", ")}; there is ${[...known.keys()].join(", ")}`);
  if (rows !== undefined && !ROWS.test(rows)) throw new Error("--rows must be a whole number of at least 1000");
  return { night, targets, merge, base, ...(rows === undefined ? {} : { rows: Number(rows) }) };
}

function projectKeyOf(repo: string): string {
  const line = readFileSync(join(repo, "sonar-project.properties"), "utf8").split(/\r?\n/).find((entry) => entry.startsWith(PROJECT_KEY));
  if (line === undefined) throw new Error("sonar-project.properties names no project");
  return line.slice(PROJECT_KEY.length).trim();
}

/** The databases' hosts, which Tirion's commands must reach to run the tests. */
function databaseHosts(env: NodeJS.ProcessEnv): string[] {
  const urls = [env["NIGHTFERRY_TEST_DATABASE_URL"], env["NIGHTFERRY_DATABASE_URL"]];
  const hosts = urls.flatMap((url) => (url && URL.canParse(url) ? [new URL(url).hostname] : []));
  return [...new Set(hosts)].filter((host) => HOST_NAME.test(host));
}

export const nightScrub = (repo: string, night: string, env: NodeJS.ProcessEnv): Scrub =>
  createScrub({ roots: { "<worktrees>": join(nightFolder(repo, night), "worktrees"), "<repo>": repo, "<nightferry>": OWN_REPO.slice(0, -1) }, env });

function crewOptions(given: NightArguments, env: NodeJS.ProcessEnv, settings: NightSettings, repo: string): CrewOptions {
  const { night, merge, base, rows } = given;
  const scrub = nightScrub(repo, night, env);
  const write = openNightLog(join(runFolder(repo, night), "night.log"), { echo: settings.echo ?? console.log });
  const log: NightLog = (role, message) => write(role, scrub(message));
  const github = withoutSecrets(env, GITHUB_TOKENS);
  return {
    night,
    repo,
    targets: new Map(given.targets.map((name) => [name, (settings.targets ?? ownTargets).get(name)!])),
    base,
    merge,
    projectKey: projectKeyOf(repo),
    log,
    scrub,
    model: settings.model?.(log) ?? createCrewModel({ apiKey: env["NVIDIA_API_KEY"] ?? "", log }),
    tableSizes:
      settings.tableSizes ??
      ((target, root) => tableSizes({ adminUrl: env["NIGHTFERRY_DATABASE_URL"] ?? "", root, target, rows: rows ?? target.rows })),
    childEnv: withoutSecrets(env),
    judge: settings.judge ?? [process.execPath, join(OWN_REPO, "src/judge/main.ts")],
    git: { ...settings.git, env: { ...github, ...settings.git?.env } },
    gh: { onRetry: (why) => logRepeatedCall(log, why), ...settings.gh, env: { ...github, ...settings.gh?.env } },
    tirion: { allowNetwork: databaseHosts(env), ...settings.tirion },
    ...(rows === undefined ? {} : { rows }),
    ...(settings.gate ? { gate: settings.gate } : {}),
    ...(settings.orphan ? { orphan: settings.orphan } : {}),
  };
}

const unitsOf = ({ night, targets }: CrewOptions) =>
  [...targets.values()].map(({ name, migration }) => ({ id: unitId(night, name), title: migration, target: name, migration }));

async function rehearseAll(options: CrewOptions, env: NodeJS.ProcessEnv, settings: NightSettings): Promise<number> {
  const { repo, childEnv, projectKey, log, gh, tirion } = options;
  const ready = await (settings.check ?? preflight)({ repo, env, childEnv, projectKey, log, gh, tirion: tirion?.command });
  if (!ready) throw new Error("a first check failed");
  const folder = nightFolder(repo, options.night);
  mkdirSync(folder, { recursive: true });
  const store = await SqliteDurableRunStore.open(join(folder, "runs.sqlite"));
  try {
    const { stages, controller, introduce } = createCrew(options, store);
    introduce();
    const results = await runNight({ ...settings.timing, units: unitsOf(options), stages, controller, store, log, signal: settings.signal });
    const well = results.filter(({ state }) => state !== "parked").length;
    return well === options.targets.size ? 0 : 1;
  } finally {
    store.close();
  }
}

/** The report is whole before a model is asked for the summary, so that nothing that happens meanwhile can cost it. */
async function reportNight({ repo, night, scrub, log, model }: CrewOptions, settings: NightSettings, over: boolean): Promise<void> {
  const place = { repo, night, scrub };
  writeReport(place);
  log(REPORTER, `the Morning Report is runs/${night}/report.md`);
  if (!over || settings.signal?.aborted) return;
  const targets = (settings.targets ?? ownTargets).values();
  const { signal, summaryTimeoutMs: timeoutMs } = settings;
  if (await askForSummary({ place, model, log, targets, timeoutMs, signal })) writeReport(place);
}

async function night(options: CrewOptions, env: NodeJS.ProcessEnv, settings: NightSettings, printError: (line: string) => void): Promise<number> {
  logBegin(options.log, options.merge, unitsOf(options));
  let code: number | undefined;
  try {
    code = await rehearseAll(options, env, settings);
  } catch (error) {
    logBrokenOff(options.log, messageOf(error));
    printError(`night: ${messageOf(error)}`);
  }
  await reportNight(options, settings, code !== undefined);
  return code ?? 1;
}

/** Runs the night, or goes on with it when it was cut off. Returns 0 when every unit is done or waits for a person. */
export async function main(args: readonly string[], env: NodeJS.ProcessEnv, settings: NightSettings = {}): Promise<number> {
  const { printError = console.error } = settings;
  try {
    const repo = realpathSync(settings.repo ?? OWN_REPO);
    const given = readArguments(args, settings.targets ?? ownTargets);
    return await night(crewOptions(given, env, settings, repo), env, settings, printError);
  } catch (error) {
    printError(`night: ${messageOf(error)}`);
    return 1;
  }
}

export function loadEnvFile(): void {
  const envFile = join(OWN_REPO, ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
}

async function runCommand(): Promise<void> {
  loadEnvFile();
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    // Not `once`: npm passes on the Ctrl-C that the terminal has already sent here, and the second must not kill the night.
    process.on(signal, () => {
      if (stop.signal.aborted) return;
      console.error(`${signal}: the night ends after the current stage; the same command goes on with it`);
      stop.abort();
    });
  }
  const code = await main(process.argv.slice(2), process.env, { signal: stop.signal });
  // A model call that was given up may still hold a timer for minutes.
  process.exit(code);
}

const started = process.argv[1];
if (started !== undefined && existsSync(started) && realpathSync(started) === fileURLToPath(import.meta.url)) await runCommand();
