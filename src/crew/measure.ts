import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { contractsIn } from "./contract.ts";
import { requireOriginal } from "./desk.ts";
import type { CrewOptions, Desk } from "./desk.ts";
import { judgedShape, rewriteShape } from "./evidence.ts";
import type { Judged, Round } from "./evidence.ts";
import { RunTimeout, run } from "./process.ts";
import { changedFiles, restoreCommit } from "./repo.ts";
import { COMMANDS, mayChange } from "./scope.ts";
import { tail } from "./text.ts";

const MINUTE_MS = 60_000;
const COMMAND_TIMEOUT_MS = 15 * MINUTE_MS;
const JUDGE_TIMEOUT_MS = 20 * MINUTE_MS;
const FAILING_LINE = /(?:^\s*(?:FAIL |× ))|(?:: error TS\d)/;
const MAX_FAILING = 20;
const OUTPUT_LENGTH = 3000;

/** Runs the judge on the worktree at `sha`. Throws when it reached no verdict, which is never taken for one. */
export async function judge(crew: CrewOptions, desk: Desk, sha: string, original?: Judged): Promise<Judged> {
  await restoreCommit({ ...crew.git, worktree: desk.worktree, sha });
  mkdirSync(desk.files, { recursive: true });
  const out = join(desk.files, "judged.json");
  rmSync(out, { force: true });
  const [program, ...first] = crew.judge;
  const args = [...first, "--target", desk.target.name, "--root", desk.worktree, "--sha", sha, "--out", out];
  if (crew.rows !== undefined) args.push("--rows", String(crew.rows));
  if (original !== undefined) {
    const file = join(desk.files, "original-for-judge.json");
    writeFileSync(file, JSON.stringify(original));
    args.push("--original", file);
  }
  const { code, stdout, stderr } = await run(program, args, { cwd: crew.repo, env: crew.childEnv, timeoutMs: JUDGE_TIMEOUT_MS });
  if (code !== 0) throw new Error(`the judge reached no verdict (exit ${code}): ${tail(stderr || stdout, 600)}`);
  const judged = judgedShape.parse(JSON.parse(readFileSync(out, "utf8")));
  if (judged.sha !== sha || judged.target !== desk.target.name) throw new Error("the judge answered about something else");
  return judged;
}

type Command = Round["commands"][number];

async function runCommand(crew: CrewOptions, desk: Desk, command: string): Promise<Command> {
  const [program = "", ...args] = command.split(" ");
  try {
    const env = { ...crew.childEnv, NO_COLOR: "1", FORCE_COLOR: undefined };
    const { code, stdout, stderr } = await run(program, args, { cwd: desk.worktree, env, timeoutMs: COMMAND_TIMEOUT_MS });
    if (code === 0) return { command, passed: true, failing: [], output: "" };
    const output = stripVTControlCharacters(`${stdout}\n${stderr}`);
    const failing = new Set(output.split("\n").filter((line) => FAILING_LINE.test(line)).map((line) => line.trim()));
    return { command, passed: false, failing: [...failing].slice(0, MAX_FAILING), output: tail(output, OUTPUT_LENGTH) };
  } catch (error) {
    if (!(error instanceof RunTimeout)) throw error;
    return { command, passed: false, failing: [], output: `it did not finish within ${COMMAND_TIMEOUT_MS / MINUTE_MS} minutes` };
  }
}

const commandReasons = ({ command, failing, output }: Command): string[] => [
  `${command} fails`,
  ...failing.map((line) => `${command}: ${line}`),
  `${command} ended with:\n${output}`,
];

/** Files, then the project's own checks, then the judge; the first that fails ends it. */
export async function testRound(crew: CrewOptions, desk: Desk, sha: string, round: number): Promise<Round> {
  await restoreCommit({ ...crew.git, worktree: desk.worktree, sha });
  const files = await changedFiles({ ...crew.git, worktree: desk.worktree, base: desk.base });
  const rewrite = desk.notes.read(`rewrite-${round}`, { sha, round }, rewriteShape);
  const contracts = await contractsIn(crew, desk, sha, files);
  const result: Round = { passed: false, reasons: [], changedFiles: files, commands: [], contracts, ...(rewrite ? { rewrite } : {}) };
  const outside = files.filter((file) => !mayChange(file, desk.target));
  if (outside.length > 0) return { ...result, reasons: outside.map((file) => `${file} was changed, and may not be; put it back as it was`) };
  for (const command of COMMANDS) {
    const ran = await runCommand(crew, desk, command);
    result.commands.push(ran);
    if (!ran.passed) return { ...result, reasons: commandReasons(ran) };
  }
  const judged = await judge(crew, desk, sha, requireOriginal(crew, desk));
  return { ...result, judged, passed: judged.verdict === "safe", reasons: judged.reasons };
}

export const measured = ({ blockedMs, boundMs }: Judged): string =>
  `median longest blocked write ${Math.round(blockedMs)} ms, bound ${Math.round(boundMs)} ms`;
