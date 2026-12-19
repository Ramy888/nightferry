import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Target } from "../judge/target.ts";
import { forbiddenPart } from "./approve.ts";
import type { Policy } from "./approve.ts";

/** What tells the judge how to judge: a rewrite that could change these could pass by moving the bar. */
const JUDGES_FILES = ["target.ts", "writers.ts", "seed.ts", "ids.ts"];

export const COMMANDS = ["npm run typecheck", "npm test"] as const;

export const editableFolders = (target: Target): string[] => [`target/${target.name}/`, "test/target/"];

/** True for the migrations that had run before the night, which are history and what the judge's copy is built from. */
const hasRun = (file: string, target: Target): boolean => file.toLowerCase() <= `${target.before}.ts`.toLowerCase();

export function lockedFiles(target: Target, worktree: string): string[] {
  const history = readdirSync(join(worktree, target.migrations)).filter((file) => hasRun(file, target));
  return [...JUDGES_FILES.map((file) => `target/${target.name}/${file}`), ...history.map((file) => `${target.migrations}/${file}`)];
}

export function policyFor(target: Target, worktree: string): Policy {
  return { root: worktree, editable: editableFolders(target), commands: COMMANDS, locked: lockedFiles(target, worktree) };
}

/** File names ignore case on macOS, so `Writers.ts` counts as `writers.ts`. */
export function mayChange(file: string, target: Target): boolean {
  if (!editableFolders(target).some((folder) => file.startsWith(folder))) return false;
  if (forbiddenPart(file) !== undefined) return false;
  const name = file.toLowerCase();
  if (JUDGES_FILES.some((locked) => name === `target/${target.name}/${locked}`)) return false;
  const migrations = `${target.migrations}/`;
  return !(name.startsWith(migrations.toLowerCase()) && hasRun(file.slice(migrations.length), target));
}
