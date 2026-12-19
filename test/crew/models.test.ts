import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel } from "@future-agi/omega-core";
import { createCrewModel, MODELS } from "../../src/crew/models.ts";

type Answer = number | "reset" | { status: number; retryAfter?: string; detail?: string; afterMs?: number };

/** Waits like a real connection: the caller's abort ends it. */
const silence = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    setTimeout(resolve, ms);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

/** A fake NVIDIA: each model plays its answers in order, then repeats the last one. */
function world(script: Partial<Record<string, Answer[]>>) {
  const asked: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const waits: number[] = [];
  const lines: string[] = [];
  let clock = 0;
  const fetch = (async (_url: unknown, init?: { body?: unknown; signal?: AbortSignal }) => {
    const sent = JSON.parse(String(init?.body)) as { model: string };
    const { model } = sent;
    asked.push(model);
    bodies.push(sent);
    const steps = script[model] ?? [200];
    const step = steps.length > 1 ? steps.shift()! : steps[0]!;
    if (step === "reset") {
      throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
    }
    const { status, retryAfter, detail, afterMs } = typeof step === "number" ? { status: step } as Exclude<Answer, number | "reset"> : step;
    if (afterMs !== undefined) {
      const started = Date.now();
      try {
        await silence(afterMs, init!.signal!);
      } finally {
        clock += Date.now() - started;
      }
    }
    const body = status === 200
      ? { id: "x", model, choices: [{ index: 0, message: { role: "assistant", content: `from ${model}` }, finish_reason: "stop" }] }
      : detail === undefined ? { error: { message: "no" } } : { status, title: "Bad Request", detail };
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...(retryAfter ? { "retry-after": retryAfter } : {}) },
    });
  }) as typeof globalThis.fetch;
  const model = createCrewModel({
    apiKey: "k",
    log: (role, message) => lines.push(`${role}: ${message}`),
    fetch,
    now: () => clock,
    sleep: async (ms) => {
      waits.push(ms);
      clock += ms;
    },
  });
  const ask = async () => (await model.provider.generate({ messages: [{ role: "user", content: "hi" }] } as never)).content;
  return { model, ask, asked, bodies, waits, lines };
}

const [ULTRA, SUPER, LIGHTNING] = MODELS;

const BRIEFLY = { enable_thinking: true, reasoning_budget: 3000 };
const NOT_AT_ALL = { enable_thinking: false };

/** The body Omega itself makes of a request, without the crew's part. */
async function omegaBody(name: string, request: unknown): Promise<unknown> {
  let body: unknown;
  const fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    body = JSON.parse(String(init?.body));
    return Response.json({ id: "x", model: name, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  }) as typeof globalThis.fetch;
  await createProviderFromModel(`nvidia:${name}`, { apiKey: "k", retry: false, oneKey: false, fetch }).generate(request as never);
  return body;
}

describe("createCrewModel", () => {
  it("asks Nemotron 3 Ultra first and says who answered", async () => {
    const w = world({});
    expect(w.model.answeredBy()).toBeUndefined();
    expect(await w.ask()).toBe(`from ${ULTRA}`);
    expect(w.model.answeredBy()).toBe(ULTRA);
    expect(w.lines).toEqual([]);
  });

  it.each<[string, Answer]>([["a rate limit", 429], ["a server error", 500], ["an overload", 503], ["a dropped connection", "reset"]])(
    "waits out %s and stays with the same model",
    async (_what, answer) => {
      const w = world({ [ULTRA]: [answer, answer, 200] });
      expect(await w.ask()).toBe(`from ${ULTRA}`);
      expect(w.waits).toEqual([2000, 4000]);
    },
  );

  it.each([[ULTRA, BRIEFLY], [SUPER, BRIEFLY], [LIGHTNING, NOT_AT_ALL]])(
    "tells %s how much to think and leaves the rest of Omega's request alone",
    async (name, thinking) => {
      const request = {
        messages: [{ role: "system", content: "Review." }, { role: "user", content: "the change – “é”" }],
        tools: [{ name: "file.read", description: "Reads a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
        maxOutputTokens: 16_000,
        temperature: 0.2,
      };
      const before = MODELS.slice(0, MODELS.indexOf(name));
      const w = world(Object.fromEntries(before.map((other) => [other, [404]])));
      await w.model.provider.generate(request as never);
      expect(w.bodies.at(-1)).toEqual({ ...(await omegaBody(name, request) as object), chat_template_kwargs: thinking });
    },
  );

  it("sends each model its own thinking through retries and fallbacks", async () => {
    const w = world({ [ULTRA]: [503, 404], [SUPER]: ["reset", 404], [LIGHTNING]: [429, 200] });
    expect(await w.ask()).toBe(`from ${LIGHTNING}`);
    expect(w.bodies.map((body) => [body["model"], body["chat_template_kwargs"]])).toEqual([
      [ULTRA, BRIEFLY],
      [ULTRA, BRIEFLY],
      [SUPER, BRIEFLY],
      [SUPER, BRIEFLY],
      [LIGHTNING, NOT_AT_ALL],
      [LIGHTNING, NOT_AT_ALL],
    ]);
  });

  it("logs only the waits longer than 30 s, with the model's name", async () => {
    const w = world({ [ULTRA]: [{ status: 429, retryAfter: "90" }, 429, 200] });
    await w.ask();
    expect(w.waits).toEqual([90_000, 4000]);
    expect(w.lines).toEqual([`Models: ${ULTRA} answered HTTP 429; asking again in 90 s`]);
  });

  it("gives a model ten minutes, then falls back to the next, and logs it", async () => {
    const w = world({ [ULTRA]: [429], [SUPER]: [429] });
    expect(await w.ask()).toBe(`from ${LIGHTNING}`);
    expect(w.model.answeredBy()).toBe(LIGHTNING);
    const total = w.waits.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeGreaterThan(2 * 500_000);
    expect(total).toBeLessThanOrEqual(2 * 600_000);
    expect(w.lines.filter((line) => line.includes("falling back"))).toEqual([
      `Models: falling back from ${ULTRA} to ${SUPER} (HTTP 429)`,
      `Models: falling back from ${SUPER} to ${LIGHTNING} (HTTP 429)`,
    ]);
  });

  it("counts the time the calls take, not only the waits", async () => {
    let clock = 0;
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      clock += 400_000;
      return new Response("{}", { status: 503 });
    }) as typeof globalThis.fetch;
    const { provider } = createCrewModel({ apiKey: "k", log: () => {}, fetch, now: () => clock, sleep: async () => {} });
    await expect(provider.generate({ messages: [{ role: "user", content: "hi" }] } as never)).rejects.toThrow();
    expect(calls).toBe(2 * MODELS.length);
  });

  it("falls back at once from a model that is not served any more", async () => {
    const w = world({ [ULTRA]: [404] });
    expect(await w.ask()).toBe(`from ${SUPER}`);
    expect(w.waits).toEqual([]);
  });

  it("leaves a degraded model at once, says why, and asks it again on the next call", async () => {
    const detail = "Function id 'abc': DEGRADED function cannot be invoked";
    const w = world({ [ULTRA]: [{ status: 400, detail }, 200] });
    expect(await w.ask()).toBe(`from ${SUPER}`);
    expect(w.asked).toEqual([ULTRA, SUPER]);
    expect(w.waits).toEqual([]);
    expect(w.lines).toEqual([`Models: falling back from ${ULTRA} to ${SUPER} (HTTP 400: ${detail})`]);

    expect(await w.ask()).toBe(`from ${ULTRA}`);
    expect(w.asked).toEqual([ULTRA, SUPER, ULTRA]);
    expect(w.model.answeredBy()).toBe(ULTRA);
  });

  it("clips a long explanation and keeps it on one line", async () => {
    const w = world({ [ULTRA]: [{ status: 400, detail: `DEGRADED\n  ${"x".repeat(500)}` }] });
    await w.ask();
    expect(w.lines).toEqual([`Models: falling back from ${ULTRA} to ${SUPER} (HTTP 400: DEGRADED ${"x".repeat(191)}…)`]);
  });

  describe("with a model that thinks before its first byte", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([...MODELS])("waits 290 s for %s", async (name) => {
      vi.useFakeTimers();
      const before = MODELS.slice(0, MODELS.indexOf(name));
      const w = world({ ...Object.fromEntries(before.map((other) => [other, [404]])), [name]: [{ status: 200, afterMs: 290_000 }] });
      const answer = w.ask();
      await vi.advanceTimersByTimeAsync(290_000);
      expect(await answer).toBe(`from ${name}`);
      expect(w.asked).toEqual([...before, name]);
    });

    it("does not ask a silent model again once its ten minutes are over", async () => {
      vi.useFakeTimers();
      const busy = { status: 429, retryAfter: "290" };
      const w = world({ [ULTRA]: [busy, busy, { status: 200, afterMs: 3_600_000 }] });
      const answer = w.ask();
      await vi.advanceTimersByTimeAsync(700_000);
      expect(await answer).toBe(`from ${SUPER}`);
      expect(w.asked).toEqual([ULTRA, ULTRA, ULTRA, SUPER]);
      expect(w.lines.at(-1)).toBe(`Models: falling back from ${ULTRA} to ${SUPER} (no answer)`);
    });
  });

  it("fails at once on a refused key, which every model would refuse", async () => {
    const w = world({ [ULTRA]: [401] });
    await expect(w.ask()).rejects.toThrow(/401/);
    expect(w.asked).toEqual([ULTRA]);
  });
});
