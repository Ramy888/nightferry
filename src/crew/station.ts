import { tool } from "@future-agi/omega-core";
import type { DurableRunStore, JsonValue, ModelProvider, ToolDefinition } from "@future-agi/omega-core";
import type { z } from "zod";
import type { Check, Stage } from "../night/night.ts";
import type { Desk } from "./desk.ts";
import { clip, messageOf } from "./text.ts";

/** One stage of the crew: an agent with one tool, and the evidence that says its work is done. */
export interface Station {
  name: string;
  role: string;
  /** Set for an agent that thinks with a language model; the others run code. */
  thinks?: { instructions: string };
  tool: string;
  description: string;
  schema: z.ZodType;
  /** Set when a failure of the tool ends the attempt instead of being shown to the model to try again. */
  failureEnds: boolean;
  input(desk: Desk, round: number): Promise<string>;
  check(desk: Desk, round: number): Promise<Check>;
  work(desk: Desk, round: number, given: unknown): Promise<void>;
  recover?(desk: Desk, round: number): Promise<void>;
}

export const CODE_MODEL = "nightferry:code";
const ENDS = "The attempt is over: ";
const MAX_ERROR = 2000;

type Request = Parameters<ModelProvider["generate"]>[0];

function toolError(request: Request): string | undefined {
  const last = request.messages.at(-1);
  if (last?.role !== "tool" || typeof last.content !== "string") return undefined;
  const { ok, error } = JSON.parse(last.content) as { ok?: boolean; error?: unknown };
  return ok === false ? String(error) : undefined;
}

/** The provider of the agents that run code: it calls the agent's only tool once, and fails when the tool did. */
export const codeProvider: ModelProvider = {
  id: CODE_MODEL,
  supports: ["text"],
  generate: async (request) => {
    const error = toolError(request);
    if (error !== undefined) throw new Error(error.replace(ENDS, ""));
    if (request.messages.at(-1)?.role === "tool") return { content: "done" };
    return { content: "", toolCalls: [{ id: "call-1", name: request.tools![0]!.name, arguments: {} }] };
  },
};

/** The same model, except that a tool failure that ends the attempt is not put before it. */
export function stoppingAtFailure(provider: ModelProvider): ModelProvider {
  return {
    id: provider.id,
    supports: provider.supports,
    generate: async (request) => {
      const error = toolError(request);
      if (error?.startsWith(ENDS)) throw new Error(error.slice(ENDS.length));
      return provider.generate(request);
    },
  };
}

interface Job {
  desk: Desk;
  round: number;
}

/** The unit and round come from the run's own record, never from the model. */
async function jobOf(store: DurableRunStore, desks: (unit: string) => Promise<Desk>, runId: unknown): Promise<Job> {
  const run = typeof runId === "string" ? await store.get(runId) : undefined;
  const { unit, round } = run?.metadata ?? {};
  if (typeof unit !== "string" || typeof round !== "number") throw new Error("the run does not say which unit and round it is for");
  return { desk: await desks(unit), round };
}

export function toolOf(station: Station, store: DurableRunStore, desks: (unit: string) => Promise<Desk>): ToolDefinition {
  return tool({
    name: station.tool,
    description: station.description,
    schema: station.schema,
    execute: async (given: unknown, context): Promise<JsonValue> => {
      try {
        const { desk, round } = await jobOf(store, desks, context.metadata?.["durableRunId"]);
        await station.work(desk, round, given);
        return { accepted: true };
      } catch (error) {
        throw new Error((station.failureEnds ? ENDS : "") + clip(messageOf(error), MAX_ERROR));
      }
    },
  });
}

export function stageOf(station: Station, modelId: string, desks: (unit: string) => Promise<Desk>): Stage {
  const { name, role, thinks, recover } = station;
  return {
    name,
    role,
    check: async ({ id }, round) => station.check(await desks(id), round),
    input: async ({ id }, round) => station.input(await desks(id), round),
    agent: () => ({
      id: `${name}-agent`,
      name: role,
      instructions: thinks?.instructions ?? `Runs ${station.tool}.`,
      model: thinks ? modelId : CODE_MODEL,
      tools: [station.tool],
      toolUseBehavior: { stopAtTools: [station.tool] },
    }),
    ...(recover ? { recover: async ({ id }, round) => recover(await desks(id), round) } : {}),
  };
}
