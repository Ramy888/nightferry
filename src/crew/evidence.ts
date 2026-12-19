import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Scrub } from "./scrub.ts";

export const planShape = z.object({
  model: z.string(),
  risks: z.array(z.object({ statement: z.string(), lock: z.string(), blocks: z.string(), why: z.string() })),
  breaksRunningApp: z.array(z.object({ writer: z.string(), reason: z.string() })),
  approach: z.string(),
});

/** The judge's result. Only what the crew reads is named; the rest is kept as it is. */
export const judgedShape = z.looseObject({
  target: z.string(),
  sha: z.string(),
  rows: z.number(),
  verdict: z.enum(["safe", "hurts"]),
  reasons: z.array(z.string()),
  blockedMs: z.number(),
  boundMs: z.number(),
  runs: z.array(z.looseObject({})),
});

export const originalShape = z.object({ judged: judgedShape });

/** Who planned the rewrite of a round and what Tirion was told; private until `round-<r>.json` repeats it. */
export const rewriteShape = z.object({ model: z.string(), instructions: z.string(), summary: z.string(), seconds: z.number() });

export const roundShape = z.object({
  passed: z.boolean(),
  reasons: z.array(z.string()),
  changedFiles: z.array(z.string()),
  commands: z.array(z.object({ command: z.string(), passed: z.boolean(), failing: z.array(z.string()), output: z.string() })),
  judged: judgedShape.optional(),
  rewrite: rewriteShape.optional(),
  /** The destructive steps that the rewrite leaves for a person to sign. */
  contracts: z.array(z.object({ file: z.string(), drops: z.array(z.string()) })).optional(),
});

const findingShape = z.object({
  file: z.string(),
  quote: z.string(),
  problem: z.string(),
  /** What has to be changed; evidence of earlier nights does not say it. */
  change: z.string().optional(),
});

export const reviewShape = z.object({
  model: z.string(),
  verdict: z.enum(["pass", "send_back"]),
  /** Whether the review really sent the unit back, which takes a finding that holds and happens once per unit. */
  sentBack: z.boolean(),
  findings: z.array(findingShape),
  /** Findings whose quote is not in the file. */
  dropped: z.array(findingShape),
});

export const gateShape = z.object({
  pullRequest: z.number(),
  verdict: z.enum(["passed", "failed"]),
  conditions: z.array(z.string()),
  issues: z.array(z.string()),
});

export const pullShape = z.object({ number: z.number(), url: z.string().optional() });

export type Pull = z.infer<typeof pullShape>;
export type Plan = z.infer<typeof planShape>;
export type Judged = z.infer<typeof judgedShape>;
export type Round = z.infer<typeof roundShape>;
export type Finding = z.infer<typeof findingShape>;
export type Review = z.infer<typeof reviewShape>;
export type Gate = z.infer<typeof gateShape>;

export interface About {
  sha: string;
  round: number;
}

export interface Evidence {
  write(name: string, about: About, body: object): void;
  /** Undefined unless the file is whole, has the shape and is about this very unit, sha and round. */
  read<T>(name: string, about: About, shape: z.ZodType<T>): T | undefined;
  /** Like `read`, for a reader that has no git to tell it the sha; it must hold the rest of the evidence against this one. */
  find<T>(name: string, round: number, shape: z.ZodType<T>): { sha: string; body: T } | undefined;
}

export interface EvidenceOptions {
  folder: string;
  unit: string;
  scrub: Scrub;
}

export function openEvidence({ folder, unit, scrub }: EvidenceOptions): Evidence {
  const fileOf = (name: string) => join(folder, `${name}.json`);
  const find: Evidence["find"] = (name, round, shape) => {
    let found: unknown;
    try {
      found = JSON.parse(readFileSync(fileOf(name), "utf8"));
    } catch {
      return undefined;
    }
    const bound = z.object({ unit: z.literal(unit), round: z.literal(round), sha: z.string() }).safeParse(found).data;
    const body = shape.safeParse(found).data;
    return bound && body ? { sha: bound.sha, body } : undefined;
  };
  return {
    find,
    write: (name, { sha, round }, body) => {
      mkdirSync(folder, { recursive: true });
      const unfinished = `${fileOf(name)}.${process.pid}.tmp`;
      writeFileSync(unfinished, `${JSON.stringify(scrub({ unit, round, sha, ...body }), null, 2)}\n`);
      renameSync(unfinished, fileOf(name));
    },
    read: (name, { sha, round }, shape) => {
      const found = find(name, round, shape);
      return found?.sha === sha ? found.body : undefined;
    },
  };
}
