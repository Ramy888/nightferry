import {
  createProviderFromModel,
  createRetryingModelProvider,
  globalModelFetch,
  isTransientModelError,
  modelErrorHttpStatus,
  withModelFallbacks,
} from "@future-agi/omega-core";
import type { ModelProvider } from "@future-agi/omega-core";
import type { NightLog } from "../night/log.ts";
import { defaultSleep } from "./process.ts";

export const MODELS = [
  "nvidia/nemotron-3-ultra-550b-a55b",
  "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
] as const;

type ModelName = (typeof MODELS)[number];

const BRIEF_THINKING = { enable_thinking: true, reasoning_budget: 3000 };
// Left alone, Super and Lightning think until their output limit and never answer. Super answers well on a budget;
// Lightning rambles on in its answer with one, so it does not think. Ultra is unmeasured and treated like Super.
const THINKING: Record<ModelName, object> = {
  "nvidia/nemotron-3-ultra-550b-a55b": BRIEF_THINKING,
  "nvidia/nemotron-3.5-super-vl-120b-a12b": BRIEF_THINKING,
  "nvidia/nemotron-3.5-lightning-30b-a3b": { enable_thinking: false },
};

export interface CrewModel {
  provider: ModelProvider;
  /** The model that gave the latest answer. */
  answeredBy(): string | undefined;
}

export interface CrewModelOptions {
  apiKey: string;
  log: NightLog;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const ROLE = "Models";
const BUDGET_MS = 600_000;
const LOGGED_WAIT_MS = 30_000;
// Omega passes this limit on to the provider, but its option type leaves it out, so it is spread in.
const STREAM_LIMITS = { firstByteTimeoutMs: 300_000 };
const DETAIL_LENGTH = 200;
const REFUSED_KEY = new Set([401, 403]);

const seconds = (ms: number): number => Math.round(ms / 1000);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The service's own explanation: Omega keeps the answer's body only at the end of the error's message. */
function detailOf(error: unknown): string | undefined {
  const message = messageOf(error);
  const start = message.indexOf("{");
  if (start === -1) return undefined;
  try {
    const { detail } = JSON.parse(message.slice(start)) as { detail?: unknown };
    if (typeof detail !== "string") return undefined;
    const line = detail.replace(/\s+/g, " ").trim();
    return line.length > DETAIL_LENGTH ? `${line.slice(0, DETAIL_LENGTH)}…` : line;
  } catch {
    return undefined;
  }
}

function describe(error: unknown): string {
  const status = modelErrorHttpStatus(error);
  if (status === undefined) return "no answer";
  const detail = detailOf(error);
  return detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`;
}

/** Omega's `extraBody` is sent nested under `extra_body`, so the field is put at the top of the body here. */
function withThinking(name: ModelName, fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return (input, init) => {
    const body = JSON.parse(String(init?.body)) as object;
    return fetch(input, { ...init, body: JSON.stringify({ ...body, chat_template_kwargs: THINKING[name] }) });
  };
}

/** One model that is asked again for up to ten minutes while it is busy or cannot be reached. */
function patient(name: ModelName, options: CrewModelOptions, answered: (name: string) => void): ModelProvider {
  const { apiKey, log, fetch = globalModelFetch(), sleep = defaultSleep, now = Date.now } = options;
  const asked = createProviderFromModel(`nvidia:${name}`, { apiKey, retry: false, oneKey: false, ...STREAM_LIMITS, fetch: withThinking(name, fetch) });
  return {
    id: asked.id,
    supports: asked.supports,
    generate: async (request) => {
      const deadline = now() + BUDGET_MS;
      const withinBudget: ModelProvider = {
        id: asked.id,
        supports: asked.supports,
        generate: async (attempt) => {
          try {
            return await asked.generate(attempt);
          } catch (error) {
            if (now() < deadline) throw error;
            // Omega's budget counts only the waits, and it resends a stalled call whatever `isTransient` says.
            // `replaySafe: false` is what stops both.
            throw Object.assign(new Error(messageOf(error)), { status: modelErrorHttpStatus(error), replaySafe: false });
          }
        },
      };
      const retrying = createRetryingModelProvider(withinBudget, {
        totalRetryBudgetMs: BUDGET_MS,
        baseDelayMs: 2000,
        maxDelayMs: 60_000,
        maxRetryAfterMs: 300_000,
        jitter: "none",
        sleep,
        // The crew's model calls have no side effect, so asking twice is always safe.
        isAdditionalReplaySafe: isTransientModelError,
        onRetry: ({ delayMs, error }) => {
          if (delayMs <= LOGGED_WAIT_MS) return;
          const status = modelErrorHttpStatus(error);
          const what = status === undefined ? "did not answer" : `answered HTTP ${status}`;
          log(ROLE, `${name} ${what}; asking again in ${seconds(delayMs)} s`);
        },
      });
      try {
        const response = await retrying.generate(request);
        answered(name);
        return response;
      } catch (error) {
        // Omega marks this error as final, and a final error stops the fallbacks, so a fresh one is thrown.
        throw Object.assign(new Error(messageOf(error)), { status: modelErrorHttpStatus(error) });
      }
    },
  };
}

export function createCrewModel(options: CrewModelOptions): CrewModel {
  let latest: string | undefined;
  const nameOf = new Map<string, string>();
  const [first, ...others] = MODELS.map((name) => {
    const provider = patient(name, options, (answering) => {
      latest = answering;
    });
    nameOf.set(provider.id, name);
    return provider;
  });
  const provider = withModelFallbacks(first!, others, {
    shouldFallback: (error) => !REFUSED_KEY.has(modelErrorHttpStatus(error) ?? 0),
    onFallback: ({ from, to, error }) =>
      options.log(ROLE, `falling back from ${nameOf.get(from) ?? from} to ${nameOf.get(to) ?? to} (${describe(error)})`),
  });
  return { provider, answeredBy: () => latest };
}
