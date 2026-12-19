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
  /** Sends the unit back to the earlier stage named `to` and starts the next round there. */
  | { state: "back"; to: string; reason: string }
  | { state: "open" };

export interface Stage {
  name: string;
  role: string;
  /** Reads evidence outside Omega (git, files, the database, GitHub). The only thing that marks a stage done. */
  check(unit: Unit, round: number): Promise<Check>;
  agent(unit: Unit, round: number): AgentSpec;
  input(unit: Unit, round: number): string | Promise<string>;
  /** Runs before a stage is handed out again after an interrupted or failed attempt, e.g. to wait for an orphaned child process. */
  recover?(unit: Unit, round: number): Promise<void>;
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
  /** A unit sent back would start a round beyond this one and is parked instead. Default 4. */
  maxRounds?: number;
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
  maxRounds: number;
  staleAfterMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  signal: AbortSignal | undefined;
}

type Outcome =
  | { kind: "done" }
  | { kind: "waiting"; reason: string }
  | { kind: "parked"; reason: string }
  | { kind: "back"; to: string; reason: string }
  | { kind: "stopped" }
  | { kind: "retry" }
  | { kind: "open" };

interface StageState {
  unit: Unit;
  stage: Stage;
  round: number;
  /** Failed attempts that left no run in the store (a throwing check, recover or agent). */
  withoutRun: number;
  reason: string | undefined;
  needsRecover: boolean;
  handedOut: boolean;
}

const ID_PATTERN = /^[a-z0-9-]+$/;
const DEFAULT_STALE_AFTER_MS = 30_000;
const DEFAULT_MAX_ROUNDS = 4;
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
  const rounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error("maxRounds must be a positive integer");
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

/** Runs written before rounds existed carry none and belong to round 1. */
function roundOf(run: DurableRunRecord): number {
  const round = run.metadata?.["round"];
  return typeof round === "number" && Number.isInteger(round) && round >= 1 ? round : 1;
}

async function highestRound(store: DurableRunStore, unit: string): Promise<number> {
  const runs = await store.list();
  return runs
    .filter((run) => run.metadata?.["unit"] === unit)
    .reduce((highest, run) => Math.max(highest, roundOf(run)), 1);
}

async function stageRuns(
  store: DurableRunStore,
  unit: string,
  stage: string,
  round: number,
): Promise<DurableRunRecord[]> {
  const runs = await store.list();
  return runs
    .filter((run) => run.metadata?.["unit"] === unit && run.metadata?.["stage"] === stage && roundOf(run) === round)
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
  const runs = await stageRuns(c.store, s.unit.id, s.stage.name, s.round);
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
  if (check.state === "back") return { kind: "back", to: check.to, reason: check.reason };
  return undefined;
}

async function prepare(c: Context, s: StageState): Promise<Outcome> {
  if (s.needsRecover) {
    try {
      await s.stage.recover?.(s.unit, s.round);
      s.needsRecover = false;
    } catch (error) {
      return failWithoutRun(c, s, `recover failed: ${message(error)}`);
    }
  }
  let check: Check;
  try {
    check = await s.stage.check(s.unit, s.round);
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
    check = await s.stage.check(s.unit, s.round);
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
    const input = await s.stage.input(s.unit, s.round);
    run = await c.controller.submit(
      s.stage.agent(s.unit, s.round),
      { input },
      { metadata: { unit: s.unit.id, stage: s.stage.name, attempt: number, round: s.round } },
    );
  } catch (error) {
    return failWithoutRun(c, s, `could not hand out the stage: ${message(error)}`);
  }
  s.handedOut = true;
  say(c, s, `attempt ${number} handed to the agent (run ${run.id})`);
  await newWorker(c).run();
  return finish(c, s, number, await c.store.get(run.id));
}

async function runStage(c: Context, unit: Unit, stage: Stage, round: number): Promise<Outcome> {
  const prior = await stageRuns(c.store, unit.id, stage.name, round);
  const counted = countedRuns(prior);
  const last = counted[counted.length - 1];
  const s: StageState = {
    unit,
    stage,
    round,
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

function park(c: Context, unit: Unit, stage: Stage, reason: string): UnitResult {
  c.log("Supervisor", `${unit.id}: parked at ${stage.name}: ${reason}`);
  return { unit: unit.id, state: "parked", stage: stage.name, reason };
}

/** Where a unit sent back to `to` restarts, or why it cannot be. */
function returnTarget(c: Context, index: number, to: string, reason: string): number | string {
  const target = c.stages.findIndex((stage) => stage.name === to);
  if (target < 0) return `sent back to "${to}", but there is no stage of that name: ${reason}`;
  if (target >= index) {
    return `sent back to "${to}", which is not earlier than ${c.stages[index]!.name}: ${reason}`;
  }
  return target;
}

async function runUnit(c: Context, unit: Unit): Promise<UnitResult | undefined> {
  let round = await highestRound(c.store, unit.id);
  let index = 0;
  while (index < c.stages.length) {
    const stage = c.stages[index]!;
    const outcome = await runStage(c, unit, stage, round);
    if (outcome.kind === "stopped") return undefined;
    if (outcome.kind === "back") {
      const target = returnTarget(c, index, outcome.to, outcome.reason);
      if (typeof target === "string") return park(c, unit, stage, target);
      if (round >= c.maxRounds) return park(c, unit, stage, outcome.reason);
      round += 1;
      const rewriter = c.stages[target]!;
      c.log("Supervisor", `${unit.id}: sent back from ${stage.role} to ${rewriter.role}, round ${round}: ${outcome.reason}`);
      index = target;
      continue;
    }
    if (outcome.kind === "waiting") {
      c.log(stage.role, `${unit.id}: waiting at ${stage.name}: ${outcome.reason}`);
      return { unit: unit.id, state: "waiting", stage: stage.name, reason: outcome.reason };
    }
    if (outcome.kind === "parked") return park(c, unit, stage, outcome.reason);
    index += 1;
    const following = c.stages[index];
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
    maxRounds: options.maxRounds ?? DEFAULT_MAX_ROUNDS,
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
