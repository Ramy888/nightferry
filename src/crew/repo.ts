import { mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { RunTimeout, run, withRetry } from "./process.ts";
import type { Attempt, RunResult } from "./process.ts";
import { messageOf } from "./text.ts";

export interface RetryTools {
  /** Attempts in all. Default 7, whose waits add up to 315 s: GitHub is out of reach for a minute at a time. */
  tries?: number;
  /** First wait between attempts; it doubles. Default 5 s. */
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Told why a call is about to be repeated. */
  onRetry?: (why: string) => void;
}

export interface GitTools {
  git?: string;
  /** Added to this process's environment, e.g. a git identity. */
  env?: NodeJS.ProcessEnv;
}

/** Reads are retried when the network fails; see `openPullRequest` and `mergePullRequest` for what is never repeated blindly. */
export interface GhTools extends RetryTools {
  gh?: string;
  env?: NodeJS.ProcessEnv;
  /** How long one gh call may run before it is killed. Default 2 minutes. */
  timeoutMs?: number;
}

export interface WorktreeOptions extends GitTools {
  repo: string;
  /** Holds one folder per unit. */
  root: string;
  unit: string;
  /** Where a new branch starts. */
  base: string;
}

export interface ResolveBaseOptions extends GitTools, RetryTools {
  repo: string;
  base: string;
  remote?: string;
}

export interface CommitOptions extends GitTools {
  worktree: string;
  unit: string;
  round: number;
  message: string;
}

export interface FindCommitOptions extends GitTools {
  repo: string;
  unit: string;
  round: number;
}

export interface PushOptions extends GitTools, RetryTools {
  worktree: string;
  unit: string;
  remote?: string;
}

export interface PullRequestOptions extends GitTools, GhTools {
  repo: string;
  unit: string;
  title: string;
  body: string;
  /** The branch the pull request targets; the repository's default when absent. */
  base?: string;
}

export interface DescribeOptions extends GhTools {
  repo: string;
  number: number;
  title: string;
  body: string;
}

export interface PullRequest {
  number: number;
  sha: string;
}

export type PullRequestState = "OPEN" | "MERGED" | "CLOSED";

export interface FoundPullRequest extends PullRequest {
  state: PullRequestState;
}

export interface FindPullRequestOptions extends GhTools {
  repo: string;
  unit: string;
}

export interface MergeOptions extends GhTools {
  repo: string;
  number: number;
  /** The head the quality gate judged. Nothing else can be merged. */
  sha: string;
}

export interface ChangedFilesOptions extends GitTools {
  worktree: string;
  base: string;
}

const UNIT = /^[a-z0-9-]+$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TRAILER = "Nightferry-Unit";
const TRIES = 7;
const WAIT_MS = 5000;
const GIT_TIMEOUT_MS = 60_000;
const NETWORK_TIMEOUT_MS = 180_000;
const GH_TIMEOUT_MS = 120_000;
const GIT_ENV: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
const GH_ENV: NodeJS.ProcessEnv = { GH_PROMPT_DISABLED: "1", NO_COLOR: "1" };
const REJECTED = /\[(remote )?rejected\]|non-fast-forward|fetch first|stale info|protected branch|declined/i;
const NETWORK =
  /could not resolve host|unable to access|connection (timed out|reset|refused)|hung up|early eof|broken pipe|ssl|tls|network is unreachable|timed out|rpc failed|returned error: 5\d\d|connect to host|temporary failure|unexpected disconnect|error connecting to|failed to connect|i\/o timeout|no such host|HTTP 5\d\d/i;
/** An answer from GitHub itself, even if it also mentions a timeout or a host. */
const GH_REFUSED = /HTTP 4\d\d|gh auth login|authentication/i;

const looksTransient = (stderr: string): boolean => !GH_REFUSED.test(stderr) && NETWORK.test(stderr);

class CommandFailed extends Error {
  readonly transient: boolean;

  constructor(message: string, transient: boolean) {
    super(message);
    this.name = "CommandFailed";
    this.transient = transient;
  }
}

const branchOf = (unit: string): string => `night/${unit}`;

const isTransient = (attempt: Attempt<unknown>): boolean =>
  !attempt.ok && (attempt.error instanceof RunTimeout || (attempt.error instanceof CommandFailed && attempt.error.transient));

const retrying = ({ tries = TRIES, waitMs = WAIT_MS, sleep, onRetry }: RetryTools) => ({
  tries,
  waitMs,
  sleep,
  onRetry: (attempt: Attempt<unknown>) => onRetry?.(attempt.ok ? "GitHub shows no effect of it" : messageOf(attempt.error)),
});

function retryTransient<T>(tools: RetryTools, attempt: () => Promise<T>): Promise<T> {
  return withRetry(attempt, { ...retrying(tools), retryable: isTransient });
}

function assertUnit(unit: string): void {
  if (!UNIT.test(unit)) throw new Error(`unit id "${unit}" may use only a-z, 0-9 and "-"`);
}

function assertRef(ref: string, what: string): void {
  if (!REF.test(ref) || ref.includes("..")) throw new Error(`${what} "${ref}" is not a plain branch or commit name`);
}

function assertRound(round: number): void {
  if (!Number.isSafeInteger(round) || round < 0) throw new Error(`round must be a non-negative integer, got ${round}`);
}

async function gitRaw(tools: GitTools, cwd: string, args: string[], input?: string, timeoutMs = GIT_TIMEOUT_MS): Promise<RunResult> {
  return run(tools.git ?? "git", args, { cwd, env: { ...GIT_ENV, ...tools.env }, timeoutMs, input });
}

async function git(tools: GitTools, cwd: string, args: string[], input?: string): Promise<string> {
  const result = await gitRaw(tools, cwd, args, input);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed (exit ${result.code}): ${result.stderr.trim()}`);
  return result.stdout;
}

const branchExists = async (tools: GitTools, repo: string, branch: string): Promise<boolean> =>
  (await gitRaw(tools, repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Worktree path to checked-out branch ref, from `git worktree list --porcelain`. */
async function listWorktrees(tools: GitTools, repo: string): Promise<Map<string, string | undefined>> {
  const listed = new Map<string, string | undefined>();
  for (const block of (await git(tools, repo, ["worktree", "list", "--porcelain"])).split("\n\n")) {
    const lines = block.split("\n");
    const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
    if (path === undefined) continue;
    listed.set(realPath(path), lines.find((line) => line.startsWith("branch "))?.slice("branch ".length));
  }
  return listed;
}

/** The commit `base` names now. A branch of the remote is fetched first, so a stale copy of it is never built on. */
export async function resolveBase(options: ResolveBaseOptions): Promise<string> {
  assertRef(options.base, "base");
  const { base, repo, remote = "origin" } = options;
  if (base.startsWith(`${remote}/`)) {
    const branch = base.slice(remote.length + 1);
    await retryTransient(options, async () => {
      const spec = `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`;
      const fetched = await gitRaw(options, repo, ["fetch", "--quiet", remote, spec], undefined, NETWORK_TIMEOUT_MS);
      if (fetched.code === 0) return;
      throw new CommandFailed(`git fetch failed (exit ${fetched.code}): ${fetched.stderr.trim()}`, NETWORK.test(fetched.stderr));
    });
  }
  return (await git(options, repo, ["rev-parse", "--verify", `${base}^{commit}`])).trim();
}

export async function openWorktree(options: WorktreeOptions): Promise<string> {
  assertUnit(options.unit);
  assertRef(options.base, "base");
  const branch = branchOf(options.unit);
  const root = resolve(options.root);
  mkdirSync(root, { recursive: true });
  const path = join(root, options.unit);
  // A worktree folder deleted by hand is still registered until pruned.
  await git(options, options.repo, ["worktree", "prune"]);
  const listed = await listWorktrees(options, options.repo);
  const here = join(realPath(root), options.unit);
  if (listed.has(here)) {
    const checkedOut = listed.get(here);
    if (checkedOut !== `refs/heads/${branch}`) {
      throw new Error(`${path} is a worktree of ${checkedOut ?? "a detached head"}, not of ${branch}`);
    }
    return path;
  }
  const args = (await branchExists(options, options.repo, branch))
    ? ["worktree", "add", path, branch]
    : ["worktree", "add", "-b", branch, path, options.base];
  await git(options, options.repo, args);
  return path;
}

/** Makes the worktree hold exactly the commit it is at, whatever was left lying in it, ignored files included. */
export async function restoreCommit(options: GitTools & { worktree: string; sha: string }): Promise<void> {
  const { worktree, sha } = options;
  const head = (await git(options, worktree, ["rev-parse", "HEAD"])).trim();
  if (head !== sha) throw new Error(`the worktree is at ${head}, not at ${sha}`);
  await git(options, worktree, ["reset", "--quiet", "--hard", sha]);
  await git(options, worktree, ["clean", "--quiet", "-ffdx"]);
}

/** The file as it is in that commit; undefined when the commit has no such file. */
export async function fileAt(options: GitTools & { repo: string; sha: string; file: string }): Promise<string | undefined> {
  const { repo, sha, file } = options;
  if ((await git(options, repo, ["ls-tree", "--name-only", "-z", sha, "--", `:(top,literal)${file}`])) !== `${file}\0`) return undefined;
  return git(options, repo, ["cat-file", "blob", `${sha}:${file}`]);
}

export const diffBetween = (options: GitTools & { repo: string; base: string; sha: string }): Promise<string> =>
  git(options, options.repo, ["diff", "--no-color", "--no-ext-diff", "--no-renames", options.base, options.sha]);

export async function commitWork(options: CommitOptions): Promise<string | undefined> {
  assertUnit(options.unit);
  assertRound(options.round);
  const text = options.message.trim();
  if (text === "") throw new Error("a commit needs a message");
  if (new RegExp(`^${TRAILER}:`, "im").test(text)) throw new Error(`the message may not carry its own ${TRAILER} trailer`);
  const branch = (await git(options, options.worktree, ["symbolic-ref", "--short", "HEAD"])).trim();
  if (branch !== branchOf(options.unit)) {
    throw new Error(`${options.worktree} is on ${branch}, not on ${branchOf(options.unit)}`);
  }
  await git(options, options.worktree, ["add", "-A"]);
  if ((await git(options, options.worktree, ["status", "--porcelain"])).trim() === "") return undefined;
  await git(options, options.worktree, ["commit", "-q", "-F", "-"], `${text}\n\n${TRAILER}: ${options.unit}/${options.round}\n`);
  return (await git(options, options.worktree, ["rev-parse", "HEAD"])).trim();
}

export async function findCommit(options: FindCommitOptions): Promise<string | undefined> {
  assertUnit(options.unit);
  assertRound(options.round);
  const branch = branchOf(options.unit);
  if (!(await branchExists(options, options.repo, branch))) return undefined;
  const log = await git(options, options.repo, [
    "log",
    `--format=%x1e%H%n%(trailers:key=${TRAILER},valueonly,unfold)`,
    `refs/heads/${branch}`,
    "--",
  ]);
  const wanted = `${options.unit}/${options.round}`;
  for (const entry of log.split("\x1e").slice(1)) {
    const [sha = "", ...values] = entry.split("\n").map((line) => line.trim());
    if (values.includes(wanted)) return sha;
  }
  return undefined;
}

async function pushOnce(options: PushOptions, remote: string, branch: string): Promise<string> {
  const ref = `refs/heads/${branch}`;
  const pushed = await gitRaw(options, options.worktree, ["push", remote, `${ref}:${ref}`], undefined, NETWORK_TIMEOUT_MS);
  if (pushed.code !== 0) {
    const transient = !REJECTED.test(pushed.stderr) && NETWORK.test(pushed.stderr);
    throw new CommandFailed(`git push failed (exit ${pushed.code}): ${pushed.stderr.trim()}`, transient);
  }
  const local = (await git(options, options.worktree, ["rev-parse", ref])).trim();
  const listed = await gitRaw(options, options.worktree, ["ls-remote", remote, ref], undefined, NETWORK_TIMEOUT_MS);
  if (listed.code !== 0) {
    throw new CommandFailed(`git ls-remote failed (exit ${listed.code}): ${listed.stderr.trim()}`, NETWORK.test(listed.stderr));
  }
  const [remoteSha = ""] = listed.stdout.trim().split(/\s+/);
  if (remoteSha !== local) {
    throw new CommandFailed(`the push went through but ${remote} has ${remoteSha || "no such branch"}, not ${local}`, false);
  }
  return local;
}

/** Pushes without ever forcing, then proves the remote branch is at the local sha. Returns that sha. */
export async function pushBranch(options: PushOptions): Promise<string> {
  assertUnit(options.unit);
  return retryTransient(options, () => pushOnce(options, options.remote ?? "origin", branchOf(options.unit)));
}

async function gh(tools: GhTools, cwd: string, args: string[]): Promise<RunResult> {
  return run(tools.gh ?? "gh", args, { cwd, env: { ...GH_ENV, ...tools.env }, timeoutMs: tools.timeoutMs ?? GH_TIMEOUT_MS });
}

interface GhAnswer extends RunResult {
  timedOut: boolean;
}

/** For a call whose timeout is no more than a failure: what it did is learned by reading afterwards. */
async function ghAnswer(tools: GhTools, cwd: string, args: string[]): Promise<GhAnswer> {
  try {
    return { ...(await gh(tools, cwd, args)), timedOut: false };
  } catch (error) {
    if (error instanceof RunTimeout) return { code: 1, stdout: "", stderr: error.message, timedOut: true };
    throw error;
  }
}

const failedTransiently = (answer: GhAnswer): boolean => answer.timedOut || (answer.code !== 0 && looksTransient(answer.stderr));

async function ghJson(tools: GhTools, cwd: string, args: string[]): Promise<unknown> {
  const what = args.slice(0, 2).join(" ");
  const result = await gh(tools, cwd, args);
  if (result.code !== 0) {
    throw new CommandFailed(`gh ${what} failed (exit ${result.code}): ${result.stderr.trim()}`, looksTransient(result.stderr));
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`gh ${what} did not answer with JSON`);
  }
}

/** A read changes nothing, so a dropped connection or a timeout is simply asked again. */
const ghRead = (tools: GhTools, cwd: string, args: string[]): Promise<unknown> =>
  retryTransient(tools, () => ghJson(tools, cwd, args));

interface PullRequestView {
  state: string;
  sha: string;
}

function asView(value: unknown): PullRequestView {
  const { state, headRefOid } = (value ?? {}) as Record<string, unknown>;
  if (typeof state !== "string" || typeof headRefOid !== "string") throw new Error("gh pr view answered without state and headRefOid");
  return { state, sha: headRefOid };
}

async function listPullRequests(options: GhTools, repo: string, branch: string, which: "open" | "all"): Promise<FoundPullRequest[]> {
  const fields = which === "all" ? "number,headRefOid,state" : "number,headRefOid";
  const limit = which === "all" ? "100" : "10";
  const listed = await ghRead(options, repo, ["pr", "list", "--head", branch, "--state", which, "--json", fields, "--limit", limit]);
  if (!Array.isArray(listed)) throw new Error("gh pr list did not answer with a list");
  return listed.map((item: unknown): FoundPullRequest => {
    const { number, headRefOid, state } = (item ?? {}) as Record<string, unknown>;
    if (typeof number !== "number" || typeof headRefOid !== "string") throw new Error("gh pr list answered without number and headRefOid");
    if (which === "open") return { number, sha: headRefOid, state: "OPEN" };
    if (state !== "OPEN" && state !== "MERGED" && state !== "CLOSED") throw new Error(`gh pr list answered with the state ${String(state)}`);
    return { number, sha: headRefOid, state };
  });
}

async function openPullRequests(options: GhTools, repo: string, branch: string): Promise<PullRequest[]> {
  const open = await listPullRequests(options, repo, branch, "open");
  return open.map(({ number, sha }) => ({ number, sha }));
}

function onlyOne(found: PullRequest[], branch: string): PullRequest | undefined {
  if (found.length > 1) throw new Error(`${found.length} pull requests are open for ${branch}; refusing to pick one`);
  return found[0];
}

/** The branch's open pull request, created only when there is none. */
export async function openPullRequest(options: PullRequestOptions): Promise<PullRequest> {
  assertUnit(options.unit);
  if (options.base !== undefined) assertRef(options.base, "base");
  const branch = branchOf(options.unit);
  const existing = onlyOne(await openPullRequests(options, options.repo, branch), branch);
  if (existing) return existing;
  const create = ["pr", "create", "--head", branch, `--title=${options.title}`, `--body=${options.body}`];
  if (options.base !== undefined) create.push("--base", options.base);
  // A create that failed or timed out may still have gone through, so it is never repeated blindly:
  // the read that follows decides, and only a network failure that left nothing behind is tried again.
  const outcome = await withRetry<PullRequest | { missing: GhAnswer }>(
    async () => {
      const created = await ghAnswer(options, options.repo, create);
      const found = onlyOne(await openPullRequests(options, options.repo, branch), branch);
      return found ?? { missing: created };
    },
    {
      ...retrying(options),
      retryable: (attempt) => attempt.ok && "missing" in attempt.value && failedTransiently(attempt.value.missing),
    },
  );
  if (!("missing" in outcome)) return outcome;
  const { missing } = outcome;
  throw new Error(`gh pr create did not open a pull request (${missing.timedOut ? "timed out" : `exit ${missing.code}`}): ${missing.stderr.trim()}`);
}

/** Gives a pull request a new title and body. Saying the same twice changes nothing, so a network failure is simply retried. */
export async function describePullRequest(options: DescribeOptions): Promise<void> {
  const { number, title, body } = options;
  await retryTransient(options, async () => {
    const edited = await gh(options, options.repo, ["pr", "edit", String(number), `--title=${title}`, `--body=${body}`]);
    if (edited.code === 0) return;
    throw new CommandFailed(`gh pr edit failed (exit ${edited.code}): ${edited.stderr.trim()}`, looksTransient(edited.stderr));
  });
}

/** Resolves when gh is logged in and GitHub accepts the login. */
export async function requireGhLogin(options: GhTools & { repo: string }): Promise<void> {
  await ghRead(options, options.repo, ["api", "user"]);
}

/** The newest pull request of the unit's branch in any state, or undefined when it never had one. */
export async function findPullRequest(options: FindPullRequestOptions): Promise<FoundPullRequest | undefined> {
  assertUnit(options.unit);
  const all = await listPullRequests(options, options.repo, branchOf(options.unit), "all");
  return all.reduce<FoundPullRequest | undefined>((newest, found) => (newest === undefined || found.number > newest.number ? found : newest), undefined);
}

/** Where a person finds the pull request. */
export async function pullRequestUrl(options: GhTools & { repo: string; number: number }): Promise<string> {
  const answer = await ghRead(options, options.repo, ["pr", "view", String(options.number), "--json", "url"]);
  const { url } = (answer ?? {}) as Record<string, unknown>;
  if (typeof url !== "string") throw new Error("gh pr view answered without url");
  return url;
}

/** Merges the pull request only if its head is exactly `sha`, and confirms it from GitHub afterwards. */
export async function mergePullRequest(options: MergeOptions): Promise<void> {
  const { number, sha } = options;
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`pull request number must be a positive integer, got ${number}`);
  if (!FULL_SHA.test(sha)) throw new Error(`"${sha}" is not a full lowercase commit sha`);
  const view = async (): Promise<PullRequestView> =>
    asView(await ghRead(options, options.repo, ["pr", "view", String(number), "--json", "state,headRefOid"]));
  const before = await view();
  if (before.state === "MERGED") {
    if (before.sha === sha) return;
    throw new Error(`pull request ${number} was merged at ${before.sha}, not at the judged ${sha}`);
  }
  if (before.state !== "OPEN") throw new Error(`pull request ${number} is ${before.state}, not open`);
  if (before.sha !== sha) throw new Error(`pull request ${number} head is ${before.sha}, not the judged ${sha}`);
  // A merge that failed or timed out may still have happened, so it is never repeated blindly: the read
  // that follows decides, and only a network failure that left the pull request open at `sha` is tried again.
  type Outcome = { merged: true } | { merged: false; again: boolean; why: string };
  const outcome = await withRetry<Outcome>(
    async () => {
      const answer = await ghAnswer(options, options.repo, ["pr", "merge", String(number), "--merge", "--match-head-commit", sha]);
      const after = await view();
      if (after.state === "MERGED" && after.sha === sha) return { merged: true };
      const succeeded = answer.code === 0 && !answer.timedOut;
      return {
        merged: false,
        again: after.state === "OPEN" && after.sha === sha && failedTransiently(answer),
        why: succeeded ? `gh reported success but the pull request is ${after.state} at ${after.sha}` : answer.stderr.trim(),
      };
    },
    {
      ...retrying(options),
      retryable: (attempt) => attempt.ok && !attempt.value.merged && attempt.value.again,
    },
  );
  if (!outcome.merged) throw new Error(`pull request ${number} was not merged at ${sha}: ${outcome.why}`);
}

/** Orders strings by UTF-16 code unit, as the default sort does, so the order is the same on every machine. */
function byCodeUnit(a: string, b: string): number {
  return Number(a > b) - Number(a < b);
}

/** Files that differ from where the worktree's branch left `base`: committed, modified, deleted or new. */
export async function changedFiles(options: ChangedFilesOptions): Promise<string[]> {
  assertRef(options.base, "base");
  const fork = (await git(options, options.worktree, ["merge-base", options.base, "HEAD"])).trim();
  const changed = await git(options, options.worktree, ["diff", "--name-only", "--no-renames", "-z", fork]);
  const added = await git(options, options.worktree, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const files = [...changed.split("\0"), ...added.split("\0")].filter((file) => file !== "");
  return [...new Set(files)].sort(byCodeUnit);
}
