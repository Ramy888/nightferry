import { describe, expect, it } from "vitest";
import {
  GateRequestError,
  waitForGate,
  type FetchLike,
  type GateOptions,
} from "../../src/sonar/gate.ts";

const LIST = "/api/project_pull_requests/list";
const STATUS = "/api/qualitygates/project_status";
const ISSUES = "/api/issues/search";

type Reply = () => Response;

const reply =
  (body: unknown, status = 200): Reply =>
  () =>
    new Response(JSON.stringify(body), { status });

const networkError: Reply = () => {
  throw new TypeError("fetch failed");
};

const prList = (sha: string): Reply =>
  reply({
    pullRequests: [
      { key: "3", commit: { sha: "other" } },
      {
        key: "7",
        status: { qualityGateStatus: "OK" },
        analysisDate: "2026-12-19T01:00:00+0000",
        commit: { sha },
      },
    ],
  });

const projectStatus = (status: string, conditions: unknown[] = []): Reply =>
  reply({ projectStatus: { status, conditions } });

/** Each path plays its replies in order, then repeats the last one. */
function harness(script: Record<string, Reply[]>) {
  const calls: URL[] = [];
  const sleeps: number[] = [];
  const counts: Record<string, number> = {};
  let clock = 0;
  const fetch: FetchLike = async (url, init) => {
    const parsed = new URL(url);
    calls.push(parsed);
    if (init.signal.aborted) throw init.signal.reason;
    const queue = script[parsed.pathname];
    if (!queue) throw new Error(`unscripted request ${parsed.pathname}`);
    const index = Math.min(counts[parsed.pathname] ?? 0, queue.length - 1);
    counts[parsed.pathname] = (counts[parsed.pathname] ?? 0) + 1;
    return queue[index]!();
  };
  return {
    calls,
    sleeps,
    paths: () => calls.map((call) => call.pathname),
    options: {
      projectKey: "acme_app",
      pullRequest: 7,
      sha: "new1",
      timeoutMs: 10_000,
      pollMs: 1_000,
      fetch,
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
    } satisfies GateOptions,
  };
}

describe("waitForGate", () => {
  it("passes when the latest analysis is for the exact sha and status is OK", async () => {
    const h = harness({ [LIST]: [prList("new1")], [STATUS]: [projectStatus("OK")] });

    const result = await waitForGate(h.options);

    expect(result).toEqual({ verdict: "passed", sha: "new1" });
    expect(h.paths()).toEqual([LIST, STATUS, LIST]);
    expect(h.sleeps).toEqual([]);
    expect(h.calls[0]?.searchParams.get("project")).toBe("acme_app");
    expect(h.calls[1]?.searchParams.get("projectKey")).toBe("acme_app");
    expect(h.calls[1]?.searchParams.get("pullRequest")).toBe("7");
  });

  it("does not count an OK status for an older commit, then passes on the fresh one", async () => {
    const h = harness({
      [LIST]: [prList("old0"), prList("new1")],
      [STATUS]: [projectStatus("OK")],
    });

    const result = await waitForGate(h.options);

    expect(result).toEqual({ verdict: "passed", sha: "new1" });
    expect(h.sleeps).toEqual([1_000]);
    expect(h.paths()).toEqual([LIST, LIST, STATUS, LIST]);
  });

  it("distrusts a status read while a newer analysis landed", async () => {
    const h = harness({
      [LIST]: [prList("new1"), prList("new2"), prList("new1")],
      [STATUS]: [projectStatus("OK")],
    });

    const result = await waitForGate(h.options);

    expect(h.paths().slice(0, 3)).toEqual([LIST, STATUS, LIST]);
    expect(h.sleeps).toEqual([1_000]);
    expect(result).toEqual({ verdict: "passed", sha: "new1" });
  });

  it("never passes when the analysis stays on another sha after the status read", async () => {
    const h = harness({
      [LIST]: [prList("new1"), prList("new2")],
      [STATUS]: [projectStatus("OK")],
    });
    h.options.timeoutMs = 2_000;

    const result = await waitForGate(h.options);

    expect(result.verdict).toBe("timeout");
  });

  it("fails with the failed conditions and open issues", async () => {
    const issue = {
      key: "AZ1",
      rule: "typescript:S2077",
      component: "acme_app:src/db.ts",
      line: 12,
      message: "Make sure this SQL is safe",
    };
    const h = harness({
      [LIST]: [prList("new1")],
      [STATUS]: [
        projectStatus("ERROR", [
          {
            status: "ERROR",
            metricKey: "new_coverage",
            comparator: "LT",
            errorThreshold: "80",
            actualValue: "61.5",
          },
          { status: "OK", metricKey: "new_bugs", comparator: "GT", errorThreshold: "0", actualValue: "0" },
        ]),
      ],
      [ISSUES]: [reply({ issues: [issue, { key: "AZ2", rule: "r", component: "c", message: "m" }] })],
    });

    const result = await waitForGate(h.options);

    expect(result).toEqual({
      verdict: "failed",
      sha: "new1",
      status: "ERROR",
      conditions: [
        {
          status: "ERROR",
          metricKey: "new_coverage",
          comparator: "LT",
          errorThreshold: "80",
          actualValue: "61.5",
        },
      ],
      issues: [issue, { key: "AZ2", rule: "r", component: "c", message: "m" }],
    });
    const issuesCall = h.calls.find((call) => call.pathname === ISSUES);
    expect(issuesCall?.searchParams.get("componentKeys")).toBe("acme_app");
    expect(issuesCall?.searchParams.get("pullRequest")).toBe("7");
    expect(issuesCall?.searchParams.get("resolved")).toBe("false");
    expect(issuesCall?.searchParams.get("ps")).toBe("100");
  });

  it("treats WARN as failed", async () => {
    const h = harness({
      [LIST]: [prList("new1")],
      [STATUS]: [projectStatus("WARN", [{ status: "WARN", metricKey: "m" }])],
      [ISSUES]: [reply({ issues: [] })],
    });

    const result = await waitForGate(h.options);

    expect(result).toMatchObject({
      verdict: "failed",
      status: "WARN",
      conditions: [{ status: "WARN", metricKey: "m" }],
      issues: [],
    });
  });

  it("times out saying what it last saw", async () => {
    const h = harness({ [LIST]: [prList("old0")] });
    h.options.timeoutMs = 2_500;

    const result = await waitForGate(h.options);

    expect(result.verdict).toBe("timeout");
    if (result.verdict !== "timeout") return;
    expect(result.reason).toContain("new1");
    expect(result.reason).toContain("latest analysis is for old0");
    expect(h.sleeps).toEqual([1_000, 1_000, 500]);
    expect(h.paths()).toEqual([LIST, LIST, LIST, LIST]);
  });

  it("keeps polling when the pull request has no analysis yet", async () => {
    const h = harness({
      [LIST]: [reply({ pullRequests: [] }), prList("new1")],
      [STATUS]: [projectStatus("OK")],
    });

    expect(await waitForGate(h.options)).toEqual({ verdict: "passed", sha: "new1" });
    expect(h.sleeps).toEqual([1_000]);
  });

  it("keeps polling while the status is NONE", async () => {
    const h = harness({
      [LIST]: [prList("new1")],
      [STATUS]: [projectStatus("NONE"), projectStatus("OK")],
    });

    expect(await waitForGate(h.options)).toEqual({ verdict: "passed", sha: "new1" });
    expect(h.sleeps).toEqual([1_000]);
  });

  it("keeps polling through HTTP 429, 5xx and a network error", async () => {
    const h = harness({
      [LIST]: [reply({}, 429), networkError, reply({}, 503), prList("new1")],
      [STATUS]: [projectStatus("OK")],
    });

    const result = await waitForGate(h.options);

    expect(result).toEqual({ verdict: "passed", sha: "new1" });
    expect(h.sleeps).toEqual([1_000, 1_000, 1_000]);
  });

  it("reports the last transient failure when it times out", async () => {
    const h = harness({ [LIST]: [networkError] });
    h.options.timeoutMs = 1_000;

    const result = await waitForGate(h.options);

    expect(result).toMatchObject({ verdict: "timeout" });
    expect(JSON.stringify(result)).toContain("fetch failed");
  });

  it("gives each request its own capped time limit", async () => {
    const h = harness({ [LIST]: [prList("new1")], [STATUS]: [projectStatus("OK")] });
    const limits: number[] = [];

    await waitForGate({
      ...h.options,
      timeoutMs: 4_000,
      requestTimeoutMs: 3_000,
      timeoutSignal: (ms) => {
        limits.push(ms);
        return new AbortController().signal;
      },
    });

    expect(limits).toEqual([3_000, 3_000, 3_000]);
  });

  it("never gives a request more time than the overall timeout has left", async () => {
    const h = harness({ [LIST]: [prList("new1")], [STATUS]: [projectStatus("OK")] });
    const limits: number[] = [];

    await waitForGate({
      ...h.options,
      timeoutMs: 500,
      timeoutSignal: (ms) => {
        limits.push(ms);
        return new AbortController().signal;
      },
    });

    expect(limits).toEqual([500, 500, 500]);
  });

  it("treats a request that hit its time limit as not known yet", async () => {
    const h = harness({ [LIST]: [prList("new1")] });
    h.options.timeoutMs = 1_000;

    const result = await waitForGate({
      ...h.options,
      timeoutSignal: () => AbortSignal.abort(new Error("request timed out")),
    });

    expect(result.verdict).toBe("timeout");
    expect(JSON.stringify(result)).toContain("request timed out");
  });

  it("treats a malformed body as not known yet", async () => {
    const h = harness({
      [LIST]: [reply({ unexpected: true }), prList("new1")],
      [STATUS]: [projectStatus("OK")],
    });

    expect(await waitForGate(h.options)).toEqual({ verdict: "passed", sha: "new1" });
    expect(h.sleeps).toEqual([1_000]);
  });

  const malformedBodies: [string, Record<string, Reply[]>][] = [
    ["a body that is not JSON", { [LIST]: [() => new Response("<html>", { status: 200 })] }],
    ["a pull request without a commit", { [LIST]: [reply({ pullRequests: [{ key: "7" }] })] }],
    ["a pull request with a non-string sha", { [LIST]: [reply({ pullRequests: [{ key: "7", commit: { sha: 5 } }] })] }],
    ["a status of an unknown kind", { [LIST]: [prList("new1")], [STATUS]: [projectStatus("MAYBE")] }],
    ["a status without projectStatus", { [LIST]: [prList("new1")], [STATUS]: [reply({})] }],
    ["conditions that are not a list", { [LIST]: [prList("new1")], [STATUS]: [reply({ projectStatus: { status: "OK", conditions: "x" } })] }],
    ["a condition without a metric", { [LIST]: [prList("new1")], [STATUS]: [projectStatus("OK", [{ status: "OK" }])] }],
    ["issues that are not a list", { [LIST]: [prList("new1")], [STATUS]: [projectStatus("ERROR")], [ISSUES]: [reply({ issues: 1 })] }],
    ["an issue with a bad line", { [LIST]: [prList("new1")], [STATUS]: [projectStatus("ERROR")], [ISSUES]: [reply({ issues: [{ key: "k", rule: "r", component: "c", message: "m", line: "3" }] })] }],
  ];

  it.each(malformedBodies)("never passes or fails on %s", async (_name, script) => {
    const h = harness(script);
    h.options.timeoutMs = 2_000;

    const result = await waitForGate(h.options);

    expect(result.verdict).toBe("timeout");
  });

  it.each([401, 403, 404])("throws on HTTP %i naming the status and path", async (status) => {
    const h = harness({ [LIST]: [reply({ errors: [] }, status)] });

    const failure = await waitForGate(h.options).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GateRequestError);
    expect((failure as Error).message).toBe(
      `SonarQube request to ${LIST} failed with HTTP ${status}`,
    );
    expect(h.sleeps).toEqual([]);
  });

  it("throws on a 403 from a later endpoint too", async () => {
    const h = harness({ [LIST]: [prList("new1")], [STATUS]: [reply({}, 403)] });

    await expect(waitForGate(h.options)).rejects.toThrow(`HTTP 403`);
  });

  it("rejects options that cannot work", async () => {
    const h = harness({});

    await expect(waitForGate({ ...h.options, pullRequest: 0 })).rejects.toThrow(RangeError);
    await expect(waitForGate({ ...h.options, pullRequest: 1.5 })).rejects.toThrow(RangeError);
    await expect(waitForGate({ ...h.options, pollMs: 0 })).rejects.toThrow(RangeError);
  });
});
