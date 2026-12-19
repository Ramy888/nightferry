import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { withRetry } from "./process.ts";
import { clip } from "./text.ts";
import { DROPPED, runTirion } from "./tirion.ts";
import type { TirionOptions, TirionResult } from "./tirion.ts";

export type TirionTools = Partial<Pick<TirionOptions, "command" | "resumes" | "resumeWaitMs" | "allowNetwork" | "killAfterMs" | "sleep">>;

export interface TirionCheckOptions {
  repo: string;
  childEnv: NodeJS.ProcessEnv;
  tirion?: TirionTools;
}

const PROMPT = "This only checks that you can be reached. Use no tools and change no files. Reply with the single word: ready\n";
const TIMEOUT_SECONDS = 90;
const KILL_AFTER_MS = 105_000;
const MODEL_REQUESTS = 3;
const TRIES = 2;
const WAIT_MS = 5000;
const REMEDY = "its provider has to be set in Tirion's settings or with TIRION_BUILD_PROVIDER_PROFILE and TIRION_BUILD_BASE_MODEL";

const canPass = ({ outcome, summary }: TirionResult): boolean =>
  outcome === "timeout" || (outcome === "failed" && DROPPED.test(summary));

/** One small request, started like a rewrite. Only how the run ended counts, not what the model answered. */
export async function requireTirion({ repo, childEnv, tirion = {} }: TirionCheckOptions): Promise<string> {
  const root = join(repo, ".nightferry");
  mkdirSync(root, { recursive: true });
  // Not below the system's temporary folder: Tirion's workspace permission fails there.
  const folder = mkdtempSync(join(root, "tirion-check-"));
  try {
    const worktree = join(folder, "work");
    mkdirSync(worktree);
    let tried = 0;
    const ask = () => {
      tried += 1;
      return runTirion({
        killAfterMs: KILL_AFTER_MS,
        ...tirion,
        env: childEnv,
        worktree,
        dir: join(folder, "files"),
        sessionId: `${basename(folder)}-${tried}`,
        prompt: PROMPT,
        timeoutSeconds: TIMEOUT_SECONDS,
        maxModelRequests: MODEL_REQUESTS,
        resumes: 0,
      });
    };
    const { outcome, summary, seconds } = await withRetry(ask, {
      tries: TRIES,
      waitMs: tirion.resumeWaitMs ?? WAIT_MS,
      sleep: tirion.sleep,
      retryable: (attempt) => attempt.ok && canPass(attempt.value),
    });
    if (outcome === "completed") return `answered in ${Math.round(seconds)} s`;
    const said = clip(summary.split(/\s+/).filter(Boolean).join(" "), 600);
    throw new Error(`${outcome}, Tirion said "${said}"; ${REMEDY}`);
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}
