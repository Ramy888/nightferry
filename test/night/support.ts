import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createOmega,
  DurableRunController,
  SqliteDurableRunStore,
  tool,
} from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import type { Check, Stage, Unit } from "../../src/night/night.ts";

export const STAGE_NAMES: ReadonlyArray<readonly [name: string, role: string]> = [
  ["plan", "Planner"],
  ["rehearse", "Rehearser"],
  ["rewrite", "Rewriter"],
];

export const unit = (id: string): Unit => ({ id, title: `Unit ${id}` });

export type Verdict = (unit: Unit, round: number) => Check;

export interface Rig {
  dir: string;
  store: SqliteDurableRunStore;
  controller: DurableRunController;
  stages: Stage[];
  /** What the fake model does the next time a stage is handed out: "work" (default), "idle" or "crash". */
  script: Record<string, string[]>;
  effects(): string[];
  close(): void;
}

/** Stage effects are small files: the tool appends to effects.txt and writes done/<unit>.<stage>, which `check` reads. */
export async function openRig(dir: string, options: { hangOn?: string } = {}): Promise<Rig> {
  mkdirSync(join(dir, "done"), { recursive: true });
  const script: Record<string, string[]> = {};
  const model = functionModel({
    id: "night-model",
    respond: (request) => {
      if (request.messages.some((message) => message.role === "tool")) return "finished";
      const first = request.messages.find((message) => message.role === "user");
      const [unitId = "", stage = ""] = String(first?.content).split(" ");
      const mode = script[`${unitId}/${stage}`]?.shift() ?? "work";
      if (mode === "crash") return new Error("model unavailable");
      if (mode === "idle") return "all done";
      return { toolCalls: [{ id: "call-1", name: "effect", arguments: { unit: unitId, stage } }] };
    },
  });
  const effect = tool({
    name: "effect",
    description: "Does the work of one stage of one unit.",
    inputSchema: {
      type: "object",
      properties: { unit: { type: "string" }, stage: { type: "string" } },
      required: ["unit", "stage"],
    },
    execute: async (input: { unit: string; stage: string }) => {
      const name = `${input.unit}/${input.stage}`;
      appendFileSync(join(dir, "effects.txt"), `${name}\n`);
      if (name === options.hangOn && existsSync(join(dir, "hang"))) {
        writeFileSync(join(dir, "marker"), name);
        // A hung tool keeps its process alive; without a timer Node would exit the child on its own.
        await new Promise(() => setInterval(() => {}, 60_000));
      }
      writeFileSync(join(dir, "done", `${input.unit}.${input.stage}`), "1");
      return { ok: true };
    },
  });
  const app = createOmega({ providers: [model], tools: [effect] });
  const store = await SqliteDurableRunStore.open(join(dir, "runs.sqlite"));
  const controller = new DurableRunController({ runtime: app.runtime, store });
  const stages = STAGE_NAMES.map(([name, role]): Stage => ({
    name,
    role,
    check: async (u): Promise<Check> =>
      existsSync(join(dir, "done", `${u.id}.${name}`))
        ? { state: "done", evidence: `done/${u.id}.${name} exists` }
        : { state: "open" },
    agent: () => ({
      id: `${name}-agent`,
      name: role,
      instructions: `You are the ${role}.`,
      model: "night-model",
      tools: ["effect"],
    }),
    input: (u) => `${u.id} ${name}`,
  }));
  return {
    dir,
    store,
    controller,
    stages,
    script,
    effects: () => (existsSync(join(dir, "effects.txt")) ? readFileSync(join(dir, "effects.txt"), "utf8").split("\n").filter(Boolean) : []),
    close: () => store.close(),
  };
}

/**
 * plan, rewrite, rehearse. The rewrite is done in a round once it has run that many times; the rehearsal is open until it has
 * run that many times, and then `verdict` says what it found. `before` runs at the start of every check of the rewrite.
 */
export function roundStages(
  rig: Rig,
  verdict: Verdict,
  before: (unitId: string, round: number) => Promise<void> = async () => {},
): Stage[] {
  const [plan, rehearse, rewrite] = rig.stages as [Stage, Stage, Stage];
  const ran = (u: Unit, stage: string) => rig.effects().filter((effect) => effect === `${u.id}/${stage}`).length;
  return [
    plan,
    {
      ...rewrite,
      check: async (u, round): Promise<Check> => {
        await before(u.id, round);
        return ran(u, "rewrite") >= round ? { state: "done", evidence: `rewrite ran for round ${round}` } : { state: "open" };
      },
    },
    {
      ...rehearse,
      check: async (u, round): Promise<Check> => (ran(u, "rehearse") < round ? { state: "open" } : verdict(u, round)),
    },
  ];
}
