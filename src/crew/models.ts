import {
  createProviderFromModel,
  createRetryingModelProvider,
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
const REFUSED_KEY = new Set([401, 403]);

const seconds = (ms: number): number => Math.round(ms / 1000);

function describe(error: unknown): string {
  const status = modelErrorHttpStatus(error);
  return status === undefined ? "no answer" : `HTTP ${status}`;
}

/** One model that is asked again for up to ten minutes while it is busy or cannot be reached. */
function patient(name: string, options: CrewModelOptions, answered: (name: string) => void): ModelProvider {
  const { apiKey, log, fetch, sleep = defaultSleep, now = Date.now } = options;
  const asked = createProviderFromModel(`nvidia:${name}`, { apiKey, retry: false, oneKey: false, ...(fetch ? { fetch } : {}) });
  return {
    id: asked.id,
    supports: asked.supports,
    generate: async (request) => {
      const deadline = now() + BUDGET_MS;
      const retrying = createRetryingModelProvider(asked, {
        totalRetryBudgetMs: BUDGET_MS,
        baseDelayMs: 2000,
        maxDelayMs: 60_000,
        maxRetryAfterMs: 300_000,
        jitter: "none",
        sleep,
        // Omega's budget counts only the waits, so the time the calls themselves take is held against it here.
        isTransient: (error) => now() < deadline && isTransientModelError(error),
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
        const message = error instanceof Error ? error.message : String(error);
        throw Object.assign(new Error(message), { status: modelErrorHttpStatus(error) });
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
