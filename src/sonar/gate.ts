const BASE_URL = "https://sonarcloud.io";
const PULL_REQUESTS_PATH = "/api/project_pull_requests/list";
const PROJECT_STATUS_PATH = "/api/qualitygates/project_status";
const ISSUES_PATH = "/api/issues/search";

export type FetchLike = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string> },
) => Promise<Response>;

export interface GateCondition {
  status: string;
  metricKey: string;
  comparator?: string;
  errorThreshold?: string;
  actualValue?: string;
}

export interface GateIssue {
  key: string;
  rule: string;
  component: string;
  line?: number;
  message: string;
}

export type GateVerdict =
  | { verdict: "passed"; sha: string }
  | {
      verdict: "failed";
      sha: string;
      status: "ERROR" | "WARN";
      conditions: GateCondition[];
      issues: GateIssue[];
    }
  | { verdict: "timeout"; reason: string };

export interface GateOptions {
  projectKey: string;
  pullRequest: number;
  sha: string;
  timeoutMs: number;
  pollMs: number;
  requestTimeoutMs?: number;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutSignal?: (ms: number) => AbortSignal;
}

export class GateRequestError extends Error {
  readonly httpStatus: number;
  readonly path: string;

  constructor(httpStatus: number, path: string) {
    super(`SonarQube request to ${path} failed with HTTP ${httpStatus}`);
    this.name = "GateRequestError";
    this.httpStatus = httpStatus;
    this.path = path;
  }
}

/** Raised for anything that may resolve on a later poll. */
class NotKnownYet extends Error {}

interface Context {
  projectKey: string;
  pullRequest: number;
  sha: string;
  deadline: number;
  requestTimeoutMs: number;
  fetch: FetchLike;
  now: () => number;
  timeoutSignal: (ms: number) => AbortSignal;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function waitForGate(options: GateOptions): Promise<GateVerdict> {
  if (!Number.isInteger(options.pullRequest) || options.pullRequest <= 0) {
    throw new RangeError("pullRequest must be a positive integer");
  }
  if (!(options.pollMs > 0)) {
    throw new RangeError("pollMs must be greater than zero");
  }
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const ctx: Context = {
    projectKey: options.projectKey,
    pullRequest: options.pullRequest,
    sha: options.sha,
    deadline: now() + options.timeoutMs,
    requestTimeoutMs: options.requestTimeoutMs ?? 10_000,
    fetch: options.fetch ?? fetch,
    now,
    timeoutSignal: options.timeoutSignal ?? ((ms) => AbortSignal.timeout(ms)),
  };

  let lastSeen = "no answer from SonarQube yet";
  for (;;) {
    try {
      return await attempt(ctx);
    } catch (error) {
      if (!(error instanceof NotKnownYet)) throw error;
      lastSeen = error.message;
    }
    const remaining = ctx.deadline - now();
    if (remaining <= 0) {
      return {
        verdict: "timeout",
        reason: `no verdict for ${options.sha} within ${options.timeoutMs} ms; last seen: ${lastSeen}`,
      };
    }
    await sleep(Math.min(options.pollMs, remaining));
  }
}

async function attempt(ctx: Context): Promise<GateVerdict> {
  const analysed = await readAnalysedSha(ctx);
  if (analysed !== ctx.sha) {
    throw new NotKnownYet(
      `latest analysis is for ${analysed}, waiting for ${ctx.sha}`,
    );
  }

  const body = await getJson(ctx, PROJECT_STATUS_PATH, {
    projectKey: ctx.projectKey,
    pullRequest: String(ctx.pullRequest),
  });
  const { status, conditions } = parseProjectStatus(body);

  // A new analysis may have landed while the status was being read.
  const confirmed = await readAnalysedSha(ctx);
  if (confirmed !== ctx.sha) {
    throw new NotKnownYet(
      `analysis moved to ${confirmed} while reading status, waiting for ${ctx.sha}`,
    );
  }

  if (status === "OK") return { verdict: "passed", sha: ctx.sha };
  if (status === "NONE") {
    throw new NotKnownYet(`status NONE for ${ctx.sha}`);
  }

  const issues = parseIssues(
    await getJson(ctx, ISSUES_PATH, {
      componentKeys: ctx.projectKey,
      pullRequest: String(ctx.pullRequest),
      resolved: "false",
      ps: "100",
    }),
  );
  return {
    verdict: "failed",
    sha: ctx.sha,
    status,
    conditions: conditions.filter((c) => c.status !== "OK"),
    issues,
  };
}

async function readAnalysedSha(ctx: Context): Promise<string> {
  const body = await getJson(ctx, PULL_REQUESTS_PATH, {
    project: ctx.projectKey,
  });
  if (!isRecord(body) || !Array.isArray(body.pullRequests)) {
    throw malformed(PULL_REQUESTS_PATH);
  }
  const wanted = String(ctx.pullRequest);
  const entry: unknown = body.pullRequests.find(
    (pr) => isRecord(pr) && String(pr.key) === wanted,
  );
  if (entry === undefined) {
    throw new NotKnownYet(`pull request ${wanted} has no analysis yet`);
  }
  if (!isRecord(entry) || !isRecord(entry.commit)) {
    throw malformed(PULL_REQUESTS_PATH);
  }
  const sha = entry.commit.sha;
  if (typeof sha !== "string") throw malformed(PULL_REQUESTS_PATH);
  return sha;
}

async function getJson(
  ctx: Context,
  path: string,
  params: Record<string, string>,
): Promise<unknown> {
  const url = new URL(path, BASE_URL);
  url.search = new URLSearchParams(params).toString();
  const remaining = Math.max(1, ctx.deadline - ctx.now());
  const signal = ctx.timeoutSignal(Math.min(ctx.requestTimeoutMs, remaining));

  let response: Response;
  try {
    response = await ctx.fetch(url.toString(), {
      signal,
      headers: { accept: "application/json" },
    });
  } catch (error) {
    throw new NotKnownYet(`${path} unreachable: ${describe(error)}`);
  }
  if (response.status === 429 || response.status >= 500) {
    throw new NotKnownYet(`${path} answered HTTP ${response.status}`);
  }
  if (!response.ok) throw new GateRequestError(response.status, path);

  try {
    return await response.json();
  } catch (error) {
    throw new NotKnownYet(`${path} body unreadable: ${describe(error)}`);
  }
}

function parseProjectStatus(body: unknown): {
  status: "OK" | "ERROR" | "WARN" | "NONE";
  conditions: GateCondition[];
} {
  const projectStatus = isRecord(body) ? body.projectStatus : undefined;
  if (!isRecord(projectStatus)) throw malformed(PROJECT_STATUS_PATH);
  const status = projectStatus.status;
  if (
    status !== "OK" &&
    status !== "ERROR" &&
    status !== "WARN" &&
    status !== "NONE"
  ) {
    throw malformed(PROJECT_STATUS_PATH);
  }
  const raw = projectStatus.conditions ?? [];
  if (!Array.isArray(raw)) throw malformed(PROJECT_STATUS_PATH);
  const conditions = raw.map((item: unknown): GateCondition => {
    if (
      !isRecord(item) ||
      typeof item.status !== "string" ||
      typeof item.metricKey !== "string"
    ) {
      throw malformed(PROJECT_STATUS_PATH);
    }
    return {
      status: item.status,
      metricKey: item.metricKey,
      ...optionalString("comparator", item.comparator),
      ...optionalString("errorThreshold", item.errorThreshold),
      ...optionalString("actualValue", item.actualValue),
    };
  });
  return { status, conditions };
}

function parseIssues(body: unknown): GateIssue[] {
  if (!isRecord(body) || !Array.isArray(body.issues)) {
    throw malformed(ISSUES_PATH);
  }
  return body.issues.map((item: unknown): GateIssue => {
    if (
      !isRecord(item) ||
      typeof item.key !== "string" ||
      typeof item.rule !== "string" ||
      typeof item.component !== "string" ||
      typeof item.message !== "string" ||
      (item.line !== undefined && typeof item.line !== "number")
    ) {
      throw malformed(ISSUES_PATH);
    }
    return {
      key: item.key,
      rule: item.rule,
      component: item.component,
      message: item.message,
      ...(item.line === undefined ? {} : { line: item.line }),
    };
  });
}

function optionalString(name: string, value: unknown): Record<string, string> {
  return typeof value === "string" ? { [name]: value } : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function malformed(path: string): NotKnownYet {
  return new NotKnownYet(`${path} returned an unexpected body shape`);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
