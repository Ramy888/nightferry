import { DurableRunWorker } from "@future-agi/omega-core";
import type {
  AgentSpec,
  DurableRunController,
  DurableRunRecord,
  DurableRunStore,
} from "@future-agi/omega-core";
import type { NightLog } from "./log.ts";

export interface Unit {
  id: string;
  title: string;
}

export type Check =
  | { state: "done"; evidence: string }
  | { state: "waiting"; reason: string }
  | { state: "open" };

export interface Stage {
  name: string;
  role: string;
  /** Reads evidence outside Omega (git, files, the database, GitHub). The only thing that marks a stage done. */
  check(unit: Unit): Promise<Check>;
  agent(unit: Unit): AgentSpec;
  input(unit: Unit): string | Promise<string>;
  /** Runs before a stage is handed out again after an interrupted or failed attempt, e.g. to wait for an orphaned child process. */
  recover?(unit: Unit): Promise<void>;
}

export interface UnitResult {
  unit: string;
  state: "done" | "waiting" | "parked";
  stage?: string;
  reason?: string;
}

export interface NightOptions {
  units: readonly Unit[];
  stages: readonly Stage[];
  controller: DurableRunController;
  store: DurableRunStore;
  log: NightLog;
  workerId?: string;
  /** Per stage, counted from the runs in the store. Default 3. */
  maxAttempts?: number;
  /** A run still `running` this long after its last heartbeat belongs to a dead process. Default 30 s. */
  recoverStaleAfterMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
}

interface Context {
  stages: readonly Stage[];
  controller: DurableRunController;
  store: DurableRunStore;
  log: NightLog;
  workerId: string;
  maxAttempts: number;
  staleAfterMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  signal: AbortSignal | undefined;
}

type Outcome =
  | { kind: "done" }
  | { kind: "waiting"; reason: string }
  | { kind: "parked"; reason: string }
  | { kind: "stopped" }
  | { kind: "retry" }
  | { kind: "open" };

interface StageState {
  unit: Unit;
  stage: Stage;
  /** Failed attempts that left no run in the store (a throwing check, recover or agent). */
  withoutRun: number;
  reason: string | undefined;
  needsRecover: boolean;
  handedOut: boolean;
}

const ID_PATTERN = /^[a-z0-9-]+$/;
const DEFAULT_STALE_AFTER_MS = 30_000;
const SETTLE_ROUNDS = 3;
const RETRY: Outcome = { kind: "retry" };
const OPEN: Outcome = { kind: "open" };
const DONE: Outcome = { kind: "done" };
const STOPPED: Outcome = { kind: "stopped" };

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function validate(options: NightOptions): void {
  const seen = new Set<string>();
  for (const unit of options.units) {
    if (!ID_PATTERN.test(unit.id)) throw new Error(`unit id "${unit.id}" may use only a-z, 0-9 and "-"`);
    if (seen.has(unit.id)) throw new Error(`duplicate unit id "${unit.id}"`);
    seen.add(unit.id);
  }
  const names = new Set<string>();
  for (const stage of options.stages) {
    if (names.has(stage.name)) throw new Error(`duplicate stage name "${stage.name}"`);
    names.add(stage.name);
  }
  const attempts = options.maxAttempts ?? 3;
  if (!Number.isInteger(attempts) || attempts < 1) throw new Error("maxAttempts must be a positive integer");
}

/**
 * Omega recovers a run whose process was killed in a tool as failed ("external effect indeterminate"),
 * after marking it recovered. A run that failed on its own merits has neither mark.
 */
export function isInterrupted(run: DurableRunRecord): boolean {
  return (
    run.status === "failed" &&
    run.metadata?.["recoveredAt"] !== undefined &&
    /indeterminate/i.test(run.error ?? "")
  );
}

async function stageRuns(store: DurableRunStore, unit: string, stage: string): Promise<DurableRunRecord[]> {
  const runs = await store.list();
  return runs
    .filter((run) => run.metadata?.["unit"] === unit && run.metadata?.["stage"] === stage)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

const countedRuns = (runs: readonly DurableRunRecord[]): DurableRunRecord[] =>
  runs.filter((run) => !isInterrupted(run));

function reasonOf(run: DurableRunRecord): string {
  if (run.status === "succeeded") return "agent claimed success without evidence";
  return run.error || `run ended ${run.status}`;
}

const liveRuns = async (store: DurableRunStore): Promise<DurableRunRecord[]> => [
  ...(await store.list("queued")),
  ...(await store.list("running")),
];

function newWorker(c: Context): DurableRunWorker {
  return new DurableRunWorker({
    controller: c.controller,
    workerId: c.workerId,
    recoverStaleAfterMs: c.staleAfterMs,
  });
}

function staleWait(running: readonly DurableRunRecord[], c: Context): number {
  const seen = running.flatMap((run) => [run.updatedAt, run.startedAt]).map((at) => Date.parse(at ?? ""));
  const last = Math.max(...seen.filter((at) => !Number.isNaN(at)), Number.NEGATIVE_INFINITY);
  const remaining = c.staleAfterMs - (c.now() - last);
  return Math.min(c.staleAfterMs, Math.max(0, Number.isFinite(remaining) ? remaining : c.staleAfterMs));
}

async function reportLeftover(c: Context, id: string): Promise<void> {
  const run = await c.store.get(id);
  if (!run) return;
  const where = `${run.metadata?.["unit"] ?? "unknown"}: ${run.metadata?.["stage"] ?? "unknown"}`;
  if (isInterrupted(run)) {
    c.log("Recovery", `${where}: run ${id} was cut off by a kill; it does not count against the attempts`);
  } else {
    c.log("Recovery", `${where}: run ${id} left by an earlier process ended ${run.status}`);
  }
}

/** One stage never has two live runs: whatever a killed process left queued or running is settled first. */
async function settleLeftovers(c: Context): Promise<void> {
  const left = await liveRuns(c.store);
  if (left.length === 0) return;
  c.log("Recovery", `${left.length} unfinished run(s) from an earlier process, settling them before anything new`);
  for (let round = 0; round < SETTLE_ROUNDS; round += 1) {
    const running = await c.store.list("running");
    if (running.length > 0) await c.sleep(staleWait(running, c));
    await newWorker(c).run();
    if ((await liveRuns(c.store)).length === 0) {
      for (const run of left) await reportLeftover(c, run.id);
      return;
    }
  }
  throw new Error("runs from an earlier process are still live; refusing to start a second one beside them");
}

function parked(s: StageState): Outcome {
  return { kind: "parked", reason: s.reason ?? "no attempts left" };
}

const say = (c: Context, s: StageState, text: string): void =>
  c.log(s.stage.role, `${s.unit.id}: ${text}`);

async function attemptsUsed(c: Context, s: StageState): Promise<number> {
  const runs = await stageRuns(c.store, s.unit.id, s.stage.name);
  return countedRuns(runs).length + s.withoutRun;
}

async function failWithoutRun(c: Context, s: StageState, why: string): Promise<Outcome> {
  s.withoutRun += 1;
  s.reason = why;
  s.needsRecover = true;
  const used = await attemptsUsed(c, s);
  say(c, s, `attempt ${used} failed: ${why}`);
  return used >= c.maxAttempts ? parked(s) : RETRY;
}

function failRun(c: Context, s: StageState, attempt: number, why: string): Outcome {
  s.reason = why;
  s.needsRecover = true;
  say(c, s, `attempt ${attempt} failed: ${why}`);
  return RETRY;
}

function verdict(c: Context, s: StageState, check: Check): Outcome | undefined {
  if (check.state === "done") {
    say(c, s, `${s.handedOut ? "done" : "already done"}: ${check.evidence}`);
    return DONE;
  }
  if (check.state === "waiting") return { kind: "waiting", reason: check.reason };
  return undefined;
}

async function prepare(c: Context, s: StageState): Promise<Outcome> {
  if (s.needsRecover) {
    try {
      await s.stage.recover?.(s.unit);
      s.needsRecover = false;
    } catch (error) {
      return failWithoutRun(c, s, `recover failed: ${message(error)}`);
    }
  }
  let check: Check;
  try {
    check = await s.stage.check(s.unit);
  } catch (error) {
    return failWithoutRun(c, s, `check failed: ${message(error)}`);
  }
  return verdict(c, s, check) ?? OPEN;
}

async function finish(c: Context, s: StageState, attempt: number, run: DurableRunRecord | undefined): Promise<Outcome> {
  if (run?.status !== "succeeded") {
    return failRun(c, s, attempt, run ? reasonOf(run) : "the run is missing from the store");
  }
  let check: Check;
  try {
    check = await s.stage.check(s.unit);
  } catch (error) {
    return failRun(c, s, attempt, `check failed: ${message(error)}`);
  }
  return verdict(c, s, check) ?? failRun(c, s, attempt, "agent claimed success without evidence");
}

async function attempt(c: Context, s: StageState): Promise<Outcome> {
  const used = await attemptsUsed(c, s);
  if (used >= c.maxAttempts) return parked(s);
  if (c.signal?.aborted) return STOPPED;
  const number = used + 1;
  let run: DurableRunRecord;
  try {
    const input = await s.stage.input(s.unit);
    run = await c.controller.submit(
      s.stage.agent(s.unit),
      { input },
      { metadata: { unit: s.unit.id, stage: s.stage.name, attempt: number } },
    );
  } catch (error) {
    return failWithoutRun(c, s, `could not hand out the stage: ${message(error)}`);
  }
  s.handedOut = true;
  say(c, s, `attempt ${number} handed to the agent (run ${run.id})`);
  await newWorker(c).run();
  return finish(c, s, number, await c.store.get(run.id));
}

async function runStage(c: Context, unit: Unit, stage: Stage): Promise<Outcome> {
  const prior = await stageRuns(c.store, unit.id, stage.name);
  const counted = countedRuns(prior);
  const last = counted[counted.length - 1];
  const s: StageState = {
    unit,
    stage,
    withoutRun: 0,
    reason: last ? reasonOf(last) : undefined,
    needsRecover: prior.length > 0,
    handedOut: false,
  };
  for (;;) {
    const gate = await prepare(c, s);
    if (gate.kind === "open") {
      const next = await attempt(c, s);
      if (next.kind !== "retry") return next;
    } else if (gate.kind !== "retry") {
      return gate;
    }
  }
}

async function runUnit(c: Context, unit: Unit): Promise<UnitResult | undefined> {
  for (const [index, stage] of c.stages.entries()) {
    const outcome = await runStage(c, unit, stage);
    if (outcome.kind === "stopped") return undefined;
    if (outcome.kind === "waiting") {
      c.log(stage.role, `${unit.id}: waiting at ${stage.name}: ${outcome.reason}`);
      return { unit: unit.id, state: "waiting", stage: stage.name, reason: outcome.reason };
    }
    if (outcome.kind === "parked") {
      c.log("Supervisor", `${unit.id}: parked at ${stage.name}: ${outcome.reason}`);
      return { unit: unit.id, state: "parked", stage: stage.name, reason: outcome.reason };
    }
    const following = c.stages[index + 1];
    if (!following) continue;
    if (c.signal?.aborted) return undefined;
    c.log(stage.role, `${unit.id}: handed to ${following.role}`);
  }
  c.log("Supervisor", `${unit.id}: every stage done`);
  return { unit: unit.id, state: "done" };
}

function tally(results: readonly UnitResult[], total: number): string {
  const count = (state: UnitResult["state"]) => results.filter((r) => r.state === state).length;
  const unfinished = total - results.length;
  const stopped = unfinished > 0 ? `, ${unfinished} not finished (stopped)` : "";
  return `night over: ${count("done")} done, ${count("waiting")} waiting, ${count("parked")} parked${stopped}`;
}

export async function runNight(options: NightOptions): Promise<UnitResult[]> {
  validate(options);
  const c: Context = {
    stages: options.stages,
    controller: options.controller,
    store: options.store,
    log: options.log,
    workerId: options.workerId ?? "nightferry",
    maxAttempts: options.maxAttempts ?? 3,
    staleAfterMs: options.recoverStaleAfterMs ?? DEFAULT_STALE_AFTER_MS,
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    now: options.now ?? Date.now,
    signal: options.signal,
  };
  const results: UnitResult[] = [];
  if (!c.signal?.aborted) {
    await settleLeftovers(c);
    for (const unit of options.units) {
      if (c.signal?.aborted) break;
      const result = await runUnit(c, unit);
      if (!result) break;
      results.push(result);
    }
  }
  c.log("Supervisor", tally(results, options.units.length));
  return results;
}
