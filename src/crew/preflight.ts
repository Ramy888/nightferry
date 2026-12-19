import type { NightLog } from "../night/log.ts";
import { close, connect } from "../rehearsal/db.ts";
import type { FetchLike } from "../sonar/gate.ts";
import { run, withRetry } from "./process.ts";
import { requireGhLogin } from "./repo.ts";
import type { GhTools } from "./repo.ts";
import { messageOf } from "./text.ts";
import { requireTirion } from "./tirion-check.ts";
import type { TirionTools } from "./tirion-check.ts";

export interface PreflightOptions {
  repo: string;
  env: NodeJS.ProcessEnv;
  childEnv: NodeJS.ProcessEnv;
  projectKey: string;
  log: NightLog;
  gh: GhTools;
  tirion?: TirionTools;
  fetch?: FetchLike;
  nodeVersion?: string;
}

type FirstCheck = [what: string, check: () => Promise<string>];

const OLDEST_NODE = [22, 18] as const;
const VERSION_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const GATE_URL = "https://sonarcloud.io/api/qualitygates/project_status";

function requireNode(version: string): string {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  const [oldestMajor, oldestMinor] = OLDEST_NODE;
  if (major > oldestMajor || (major === oldestMajor && minor >= oldestMinor)) return version;
  throw new Error(`Node ${version} is too old, ${OLDEST_NODE.join(".")} or later is needed`);
}

async function requireDatabase(env: NodeJS.ProcessEnv): Promise<string> {
  const url = env["NIGHTFERRY_DATABASE_URL"];
  if (!url) throw new Error("NIGHTFERRY_DATABASE_URL is not set");
  if (!env["NIGHTFERRY_TEST_DATABASE_URL"]) throw new Error("NIGHTFERRY_TEST_DATABASE_URL is not set, and the tests of a rewrite need it");
  const client = await connect(url);
  try {
    const { rows } = await client.query<{ server_version: string }>("SHOW server_version");
    return `version ${rows[0]!.server_version}`;
  } finally {
    await close(client);
  }
}

async function requireProgram(command: string, cwd: string, env: NodeJS.ProcessEnv | undefined): Promise<string> {
  const { code, stdout, stderr } = await run(command, ["--version"], { cwd, env, timeoutMs: VERSION_TIMEOUT_MS });
  if (code !== 0) throw new Error(`exit ${code}: ${stderr.trim()}`);
  return stdout.trim().split("\n")[0] ?? "";
}

function requireKey(env: NodeJS.ProcessEnv): string {
  if (!env["NVIDIA_API_KEY"]) throw new Error("NVIDIA_API_KEY is not set");
  return "set";
}

async function requireGate({ projectKey, fetch = globalThis.fetch, gh }: PreflightOptions): Promise<string> {
  const url = `${GATE_URL}?${new URLSearchParams({ projectKey })}`;
  const ask = () => fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), headers: { accept: "application/json" } });
  const response = await withRetry(ask, {
    tries: gh.tries ?? 7,
    waitMs: gh.waitMs ?? 5000,
    sleep: gh.sleep,
    retryable: (attempt) => !attempt.ok || attempt.value.status >= 500 || attempt.value.status === 429,
  });
  if (!response.ok) throw new Error(`SonarQube answered HTTP ${response.status} for ${projectKey}`);
  const body = (await response.json()) as { projectStatus?: { status?: unknown } } | null;
  if (typeof body?.projectStatus?.status !== "string") throw new Error(`SonarQube gave no gate status for ${projectKey}`);
  return `${projectKey} is readable`;
}

/** Checks everything the night needs, one log line each, and stops at the first thing that is missing. */
export async function preflight(options: PreflightOptions): Promise<boolean> {
  const { env, log } = options;
  const checks: FirstCheck[] = [
    ["Node", async () => requireNode(options.nodeVersion ?? process.versions.node)],
    ["Postgres", () => requireDatabase(env)],
    ["tirion", () => requireProgram(options.tirion?.command ?? "tirion", options.repo, options.childEnv)],
    ["gh", () => requireProgram(options.gh.gh ?? "gh", options.repo, options.gh.env)],
    ["gh login", () => requireGhLogin({ ...options.gh, repo: options.repo }).then(() => "accepted by GitHub")],
    ["model key", async () => requireKey(env)],
    ["quality gate", () => requireGate(options)],
    // Last, because it is the only one that costs a model request.
    ["Tirion's provider", () => requireTirion(options)],
  ];
  for (const [what, check] of checks) {
    try {
      log("Supervisor", `check ${what}: ${await check()}`);
    } catch (error) {
      log("Supervisor", `check ${what} failed, so nothing is started: ${messageOf(error) || String(error)}`);
      return false;
    }
  }
  return true;
}
