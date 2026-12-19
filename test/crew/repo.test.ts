import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  changedFiles,
  commitWork,
  findCommit,
  findPullRequest,
  mergePullRequest,
  openPullRequest,
  openWorktree,
  pullRequestUrl,
  pushBranch,
  resolveBase,
  restoreCommit,
} from "../../src/crew/repo.ts";
import { cleanUp, makeFakeGh, makeFixture, makeGitWrapper, tempDir } from "./support.ts";
import type { Fixture, PushStep } from "./support.ts";
import { timeOutOnce } from "./time-out.ts";

let fx: Fixture;

beforeEach(() => {
  fx = makeFixture();
});
afterEach(cleanUp);

const open = (unit = "demo") => openWorktree({ repo: fx.repo, root: fx.root, unit, base: "main", env: fx.env });

async function commitFile(worktree: string, unit: string, round: number, file = `${unit}-${round}.sql`): Promise<string> {
  writeFileSync(join(worktree, file), `-- ${unit} round ${round}\n`);
  const sha = await commitWork({ worktree, unit, round, message: `Work of ${unit}`, env: fx.env });
  if (!sha) throw new Error("nothing was committed");
  return sha;
}

describe("resolveBase", () => {
  it("fetches a branch of the remote first, through a network failure", async () => {
    const other = join(fx.dir, "other");
    fx.git(fx.dir, "clone", "-q", fx.remote, other);
    fx.git(other, "commit", "-q", "--allow-empty", "-m", "Newer");
    fx.git(other, "push", "-q", "origin", "main");
    const wrapper = makeGitWrapper(fx.dir, ["network"]);
    const env = { ...fx.env, ...wrapper.env };
    const base = await resolveBase({ repo: fx.repo, base: "origin/main", git: wrapper.command, env, sleep: async () => {} });
    expect(base).toBe(fx.git(other, "rev-parse", "HEAD").trim());
    expect(wrapper.pushes()).toBe(2);
  });

  it("fails for a branch or a commit that does not exist", async () => {
    await expect(resolveBase({ repo: fx.repo, base: "origin/ghost", env: fx.env })).rejects.toThrow(/git fetch failed/);
    await expect(resolveBase({ repo: fx.repo, base: "ghost", env: fx.env })).rejects.toThrow(/rev-parse/);
  });
});

describe("restoreCommit", () => {
  it("removes whatever the commit does not hold, and refuses a worktree at another commit", async () => {
    const worktree = await open();
    const sha = await commitFile(worktree, "demo", 1);
    writeFileSync(join(worktree, "README.md"), "changed\n");
    writeFileSync(join(worktree, "extra.txt"), "x\n");
    await restoreCommit({ worktree, sha, env: fx.env });
    expect(fx.git(worktree, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(worktree, "README.md"), "utf8")).toBe("# demo\n");
    await expect(restoreCommit({ worktree, sha: "a".repeat(40), env: fx.env })).rejects.toThrow(/not at a+/);
  });
});

describe("openWorktree", () => {
  it("creates the branch from the base and a worktree for it", async () => {
    const path = await open();
    expect(path).toBe(join(fx.root, "demo"));
    expect(fx.git(path, "symbolic-ref", "--short", "HEAD").trim()).toBe("night/demo");
    expect(readFileSync(join(path, "README.md"), "utf8")).toBe("# demo\n");
    expect(fx.git(path, "rev-parse", "HEAD")).toBe(fx.git(fx.repo, "rev-parse", "main"));
  });

  it("returns the existing worktree the second time", async () => {
    const first = await open();
    writeFileSync(join(first, "keep.txt"), "uncommitted\n");
    expect(await open()).toBe(first);
    expect(readFileSync(join(first, "keep.txt"), "utf8")).toBe("uncommitted\n");
    expect(fx.git(fx.repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
  });

  it("is not broken by a worktree folder deleted by hand, and keeps the branch's work", async () => {
    const path = await open();
    const sha = await commitFile(path, "demo", 1);
    rmSync(path, { recursive: true, force: true });
    expect(await open()).toBe(path);
    expect(fx.git(path, "rev-parse", "HEAD").trim()).toBe(sha);
    expect(readFileSync(join(path, "demo-1.sql"), "utf8")).toContain("round 1");
  });

  it("works when the root folder itself was deleted", async () => {
    await open();
    rmSync(fx.root, { recursive: true, force: true });
    expect(await open()).toBe(join(fx.root, "demo"));
  });

  it("refuses a folder that is a worktree of another branch", async () => {
    mkdirSync(fx.root, { recursive: true });
    fx.git(fx.repo, "worktree", "add", "-q", "-b", "elsewhere", join(fx.root, "demo"), "main");
    await expect(open()).rejects.toThrow(/not of night\/demo/);
  });

  it("refuses a worktree folder with a detached head", async () => {
    mkdirSync(fx.root, { recursive: true });
    fx.git(fx.repo, "worktree", "add", "-q", "--detach", join(fx.root, "demo"), "main");
    await expect(open()).rejects.toThrow(/detached head/);
  });

  it("refuses any other unit id, or base, before running git", async () => {
    const options = { repo: fx.repo, root: fx.root, base: "main", git: join(fx.dir, "no-git-here") };
    for (const unit of ["", "Demo", "demo/x", "../x", "demo x", "demo\n", "démo"]) {
      await expect(openWorktree({ ...options, unit })).rejects.toThrow(/may use only a-z/);
    }
    for (const base of ["", "--force", "../x", "a..b", "a b"]) {
      await expect(openWorktree({ ...options, unit: "demo", base })).rejects.toThrow(/plain branch/);
    }
  });
});

describe("commitWork", () => {
  it("commits everything with the unit and round as a trailer, and returns the sha", async () => {
    const worktree = await open();
    mkdirSync(join(worktree, "sub"));
    writeFileSync(join(worktree, "sub", "m.sql"), "alter table t add column c int;\n");
    writeFileSync(join(worktree, "old.txt"), "changed\n");
    const sha = await commitWork({ worktree, unit: "demo", round: 1, message: "Rewrite the migration\n\nLong body.\n", env: fx.env });
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(fx.git(worktree, "rev-parse", "HEAD").trim()).toBe(sha);
    expect(fx.git(worktree, "log", "-1", "--format=%B")).toBe("Rewrite the migration\n\nLong body.\n\nNightferry-Unit: demo/1\n\n");
    expect(fx.git(worktree, "show", "--name-only", "--format=", "HEAD").trim().split("\n").sort((a, b) => Number(a > b) - Number(a < b))).toEqual(["old.txt", "sub/m.sql"]);
    expect(fx.git(worktree, "status", "--porcelain")).toBe("");
  });

  it("returns undefined when there is nothing to commit, so a second call cannot commit twice", async () => {
    const worktree = await open();
    const sha = await commitFile(worktree, "demo", 1);
    expect(await commitWork({ worktree, unit: "demo", round: 1, message: "Again", env: fx.env })).toBeUndefined();
    expect(fx.git(worktree, "rev-parse", "HEAD").trim()).toBe(sha);
    expect(fx.git(worktree, "rev-list", "--count", "main..HEAD").trim()).toBe("1");
  });

  it("refuses a worktree that is on another branch", async () => {
    const worktree = await open();
    fx.git(worktree, "checkout", "-q", "-b", "other");
    writeFileSync(join(worktree, "x.txt"), "x\n");
    await expect(commitWork({ worktree, unit: "demo", round: 1, message: "m", env: fx.env })).rejects.toThrow(/not on night\/demo/);
  });

  it("refuses what would make the trailer wrong", async () => {
    const worktree = await open();
    writeFileSync(join(worktree, "x.txt"), "x\n");
    const base = { worktree, unit: "demo", round: 1, message: "m", env: fx.env };
    await expect(commitWork({ ...base, message: "  \n" })).rejects.toThrow(/needs a message/);
    await expect(commitWork({ ...base, message: "m\n\nNightferry-Unit: other/9" })).rejects.toThrow(/own Nightferry-Unit/);
    await expect(commitWork({ ...base, round: -1 })).rejects.toThrow(/round/);
    await expect(commitWork({ ...base, round: 1.5 })).rejects.toThrow(/round/);
    await expect(commitWork({ ...base, unit: "Demo" })).rejects.toThrow(/may use only/);
  });
});

describe("findCommit", () => {
  it("finds the sha carrying exactly that trailer, and not a longer unit or round", async () => {
    const demo = await open("demo");
    const demo2 = await open("demo-2");
    const one = await commitFile(demo, "demo", 1);
    const ten = await commitFile(demo, "demo", 10);
    const other = await commitFile(demo2, "demo-2", 1);
    const find = (unit: string, round: number) => findCommit({ repo: fx.repo, unit, round, env: fx.env });
    expect(await find("demo", 1)).toBe(one);
    expect(await find("demo", 10)).toBe(ten);
    expect(await find("demo-2", 1)).toBe(other);
    expect(await find("demo", 2)).toBeUndefined();
    expect(await find("demo", 100)).toBeUndefined();
    expect(await find("demo", 0)).toBeUndefined();
    expect(await find("demo-2", 10)).toBeUndefined();
  });

  it("ignores commits without a trailer and finds nothing for a unit without a branch", async () => {
    const worktree = await open();
    writeFileSync(join(worktree, "x.txt"), "x\n");
    fx.git(worktree, "add", "-A");
    fx.git(worktree, "commit", "-q", "-m", "Mentions Nightferry-Unit: demo/1 in passing");
    expect(await findCommit({ repo: fx.repo, unit: "demo", round: 1, env: fx.env })).toBeUndefined();
    expect(await findCommit({ repo: fx.repo, unit: "ghost", round: 1, env: fx.env })).toBeUndefined();
  });

  it("refuses an invalid unit or round", async () => {
    await expect(findCommit({ repo: fx.repo, unit: "../x", round: 1, env: fx.env })).rejects.toThrow(/may use only/);
    await expect(findCommit({ repo: fx.repo, unit: "demo", round: Number.NaN, env: fx.env })).rejects.toThrow(/round/);
  });
});

describe("pushBranch", () => {
  const remoteSha = () => fx.git(fx.remote, "rev-parse", "refs/heads/night/demo").trim();

  async function pushWith(plan: PushStep[], extra: { tries?: number; waitMs?: number | undefined } = {}) {
    const wrapper = makeGitWrapper(fx.dir, plan);
    const waits: number[] = [];
    const worktree = await open();
    const sha = await commitFile(worktree, "demo", 1);
    const push = () =>
      pushBranch({
        worktree,
        unit: "demo",
        git: wrapper.command,
        env: { ...fx.env, ...wrapper.env },
        waitMs: 10,
        sleep: async (ms) => {
          waits.push(ms);
        },
        ...extra,
      });
    return { wrapper, waits, worktree, sha, push };
  }

  it("pushes and proves that the remote branch has the local sha", async () => {
    const { push, sha, waits, wrapper } = await pushWith([]);
    expect(await push()).toBe(sha);
    expect(remoteSha()).toBe(sha);
    expect(wrapper.pushes()).toBe(1);
    expect(waits).toEqual([]);
  });

  it("pushing again with nothing new still proves the remote is current", async () => {
    const { push, sha } = await pushWith([]);
    await push();
    expect(await push()).toBe(sha);
  });

  it("retries network failures, waiting twice as long each time", async () => {
    const { push, sha, waits, wrapper } = await pushWith(["network", "network"]);
    expect(await push()).toBe(sha);
    expect(remoteSha()).toBe(sha);
    expect(wrapper.pushes()).toBe(3);
    expect(waits).toEqual([10, 20]);
  });

  it("gives up when the network keeps failing", async () => {
    const { push, waits, wrapper } = await pushWith(["network", "network", "network", "network"], { tries: 3 });
    await expect(push()).rejects.toThrow(/Could not resolve host/);
    expect(wrapper.pushes()).toBe(3);
    expect(waits).toEqual([10, 20]);
    expect(() => remoteSha()).toThrow();
  });

  it("waits out an unreachable GitHub for at least five minutes unless told otherwise", async () => {
    const { push, waits } = await pushWith(Array.from({ length: 20 }, () => "network" as const), { waitMs: undefined });
    await expect(push()).rejects.toThrow(/Could not resolve host/);
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(300_000);
  });

  it("does not retry a rejected push, and never forces it", async () => {
    const { push, waits, wrapper, worktree, sha } = await pushWith([]);
    const other = join(fx.dir, "other");
    fx.git(fx.dir, "clone", "-q", fx.remote, other);
    fx.git(other, "checkout", "-q", "-b", "night/demo");
    writeFileSync(join(other, "theirs.txt"), "theirs\n");
    fx.git(other, "add", "-A");
    fx.git(other, "commit", "-q", "-m", "Somebody else's work");
    fx.git(other, "push", "-q", "origin", "night/demo");
    const theirs = remoteSha();
    await expect(push()).rejects.toThrow(/rejected|fetch first|non-fast-forward/);
    expect(wrapper.pushes()).toBe(1);
    expect(waits).toEqual([]);
    expect(remoteSha()).toBe(theirs);
    expect(theirs).not.toBe(sha);
    expect(fx.git(worktree, "rev-parse", "HEAD").trim()).toBe(sha);
  });

  it("does not take a push that reported success but left no branch on the remote", async () => {
    const { push, waits, wrapper } = await pushWith(["silent"]);
    await expect(push()).rejects.toThrow(/no such branch/);
    expect(wrapper.pushes()).toBe(1);
    expect(waits).toEqual([]);
  });

  it("refuses an invalid unit", async () => {
    await expect(pushBranch({ worktree: fx.repo, unit: "../x", env: fx.env })).rejects.toThrow(/may use only/);
  });
});

describe("changedFiles", () => {
  it("lists committed, modified, deleted and new files since the branch left the base", async () => {
    const worktree = await open();
    await commitFile(worktree, "demo", 1, "committed.sql");
    writeFileSync(join(worktree, "README.md"), "# changed\n");
    rmSync(join(worktree, "old.txt"));
    writeFileSync(join(worktree, "fresh.sql"), "select 1;\n");
    mkdirSync(join(worktree, "sub"));
    writeFileSync(join(worktree, "sub", "deep.sql"), "select 2;\n");
    writeFileSync(join(fx.repo, "main-only.txt"), "advanced\n");
    fx.git(fx.repo, "add", "-A");
    fx.git(fx.repo, "commit", "-q", "-m", "Main moves on");
    expect(await changedFiles({ worktree, base: "main", env: fx.env })).toEqual([
      "README.md",
      "committed.sql",
      "fresh.sql",
      "old.txt",
      "sub/deep.sql",
    ]);
  });

  it("lists nothing for a clean worktree, and refuses an odd base", async () => {
    const worktree = await open();
    expect(await changedFiles({ worktree, base: "main", env: fx.env })).toEqual([]);
    await expect(changedFiles({ worktree, base: "--help", env: fx.env })).rejects.toThrow(/plain branch/);
  });
});

describe("pull requests", () => {
  const SHA = "a".repeat(40);
  const NEW = "b".repeat(40);
  const pr = (number: number, state = "OPEN", headRefOid = SHA, head = "night/demo") => ({ number, head, state, headRefOid });

  const NETWORK_FAILURES = [
    "error connecting to api.github.com\nCheck your internet connection or https://githubstatus.com",
    "fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com",
    "failed to connect to github.com port 443 after 75003 ms: Couldn't connect to server",
    "Post \"https://api.github.com/graphql\": dial tcp 140.82.121.6:443: i/o timeout",
    "HTTP 502: Bad Gateway (https://api.github.com/graphql)",
    "HTTP 503: Service Unavailable",
    "read tcp 10.0.0.2:5555->140.82.121.6:443: read: connection reset by peer",
  ];
  const REFUSALS = [
    "HTTP 404: Not Found (https://api.github.com/repos/o/r/pulls/9)",
    "To get started with GitHub CLI, please run:  gh auth login",
    "HTTP 401: Bad credentials (https://api.github.com/graphql)",
    "HTTP 403: Resource not accessible by personal access token",
    "GraphQL: Could not resolve to a Repository with the name 'o/r'. (repository)",
  ];
  const failTimes = (message: string, times: number) => Array.from({ length: times }, () => ({ fail: message }));
  const NETWORK = NETWORK_FAILURES[0] as string;

  function rig(initial: Parameters<typeof makeFakeGh>[1] = {}) {
    const gh = makeFakeGh(tempDir(), { headSha: SHA, ...initial });
    const waits: number[] = [];
    const base = {
      repo: tempDir(),
      gh: gh.command,
      env: gh.env,
      waitMs: 10,
      sleep: async (ms: number) => {
        waits.push(ms);
      },
    };
    return { gh, base, waits };
  }
  const openTimingOut = ({ gh, base }: ReturnType<typeof rig>) =>
    timeOutOnce(gh.hung, 500, () => openPullRequest({ ...base, unit: "demo", title: "t", body: "b", timeoutMs: 500 }));
  const mergeTimingOut = ({ gh, base }: ReturnType<typeof rig>) =>
    timeOutOnce(gh.hung, 500, () => mergePullRequest({ ...base, number: 7, sha: SHA, timeoutMs: 500 }));
  const calls = (gh: ReturnType<typeof makeFakeGh>, verb: string) => gh.state().calls.filter((call) => call[1] === verb);

  describe("openPullRequest", () => {
    it("creates the pull request only when there is none, and finds it afterwards", async () => {
      const { gh, base } = rig();
      const options = { ...base, unit: "demo", title: "Rewrite the migration", body: "Rehearsed overnight." };
      expect(await openPullRequest(options)).toEqual({ number: 1, sha: SHA });
      expect(await openPullRequest(options)).toEqual({ number: 1, sha: SHA });
      const creates = gh.state().calls.filter((call) => call[1] === "create");
      expect(creates).toEqual([["pr", "create", "--head", "night/demo", "--title=Rewrite the migration", "--body=Rehearsed overnight."]]);
      expect(gh.state().calls.find((call) => call[1] === "list")).toEqual([
        "pr", "list", "--head", "night/demo", "--state", "open", "--json", "number,headRefOid", "--limit", "10",
      ]);
    });

    it("returns the open pull request of the branch without creating another", async () => {
      const { gh, base } = rig({ prs: [pr(4, "CLOSED"), pr(5), pr(6, "OPEN", NEW, "night/other")] });
      expect(await openPullRequest({ ...base, unit: "demo", title: "t", body: "b" })).toEqual({ number: 5, sha: SHA });
      expect(gh.state().calls.some((call) => call[1] === "create")).toBe(false);
    });

    it("passes the base branch when given, and cannot mistake a title for a flag", async () => {
      const { gh, base } = rig();
      await openPullRequest({ ...base, unit: "demo", title: "--web", body: "--draft", base: "main" });
      expect(gh.state().calls.find((call) => call[1] === "create")).toEqual([
        "pr", "create", "--head", "night/demo", "--title=--web", "--body=--draft", "--base", "main",
      ]);
    });

    it("finds the pull request when gh created it and then failed to say so", async () => {
      const { base } = rig({ createFails: true });
      expect(await openPullRequest({ ...base, unit: "demo", title: "t", body: "b" })).toEqual({ number: 1, sha: SHA });
    });

    it("fails when no pull request exists after trying to create one", async () => {
      const { base } = rig({ createNoop: true });
      await expect(openPullRequest({ ...base, unit: "demo", title: "t", body: "b", tries: 1 })).rejects.toThrow(
        /did not open a pull request.*HTTP 502/,
      );
    });

    it("retries a read on every network-looking failure, waiting twice as long each time", async () => {
      for (const message of NETWORK_FAILURES) {
        const { gh, base, waits } = rig({ prs: [pr(5)], plan: { list: failTimes(message, 2) } });
        expect(await openPullRequest({ ...base, unit: "demo", title: "t", body: "b" })).toEqual({ number: 5, sha: SHA });
        expect(calls(gh, "list")).toHaveLength(3);
        expect(waits).toEqual([10, 20]);
      }
    });

    it("retries a read that times out", async () => {
      const slow = rig({ prs: [pr(5)], plan: { list: [{ hang: true }] } });
      expect(await openTimingOut(slow)).toEqual({ number: 5, sha: SHA });
      expect(calls(slow.gh, "list")).toHaveLength(2);
      expect(slow.waits).toEqual([10]);
    });

    it("gives up on a read when the network keeps failing", async () => {
      const { gh, base, waits } = rig({ plan: { list: failTimes(NETWORK, 5) } });
      await expect(openPullRequest({ ...base, unit: "demo", title: "t", body: "b", tries: 3 })).rejects.toThrow(/error connecting to api.github.com/);
      expect(calls(gh, "list")).toHaveLength(3);
      expect(waits).toEqual([10, 20]);
      expect(calls(gh, "create")).toEqual([]);
    });

    it("never retries a real refusal", async () => {
      for (const message of REFUSALS) {
        const { gh, base, waits } = rig({ plan: { list: failTimes(message, 3) } });
        await expect(openPullRequest({ ...base, unit: "demo", title: "t", body: "b" })).rejects.toThrow(message.split("\n")[0] as string);
        expect(calls(gh, "list")).toHaveLength(1);
        expect(waits).toEqual([]);
      }
    });

    it("creates again when the first create failed and GitHub still shows nothing", async () => {
      const { gh, base, waits } = rig({ plan: { create: failTimes(NETWORK, 1) } });
      expect(await openPullRequest({ ...base, unit: "demo", title: "t", body: "b" })).toEqual({ number: 1, sha: SHA });
      expect(calls(gh, "create")).toHaveLength(2);
      expect(waits).toEqual([10]);
    });

    it("does not create again when the failed create went through", async () => {
      const { gh, base, waits } = rig({ plan: { create: [{ fail: NETWORK, effect: true }] } });
      expect(await openPullRequest({ ...base, unit: "demo", title: "t", body: "b" })).toEqual({ number: 1, sha: SHA });
      expect(calls(gh, "create")).toHaveLength(1);
      expect(gh.state().prs).toHaveLength(1);
      expect(waits).toEqual([]);
    });

    it("decides by the read after a create that timed out", async () => {
      const went = rig({ plan: { create: [{ hang: true, effect: true }] } });
      expect(await openTimingOut(went)).toEqual({ number: 1, sha: SHA });
      expect(calls(went.gh, "create")).toHaveLength(1);
      const lost = rig({ plan: { create: [{ hang: true }] } });
      expect(await openTimingOut(lost)).toEqual({ number: 1, sha: SHA });
      expect(calls(lost.gh, "create")).toHaveLength(2);
      expect(lost.gh.state().prs).toHaveLength(1);
    });

    it("stops creating after the given tries, and never creates after a refusal", async () => {
      const tired = rig({ plan: { create: failTimes(NETWORK, 5) } });
      await expect(openPullRequest({ ...tired.base, unit: "demo", title: "t", body: "b", tries: 3 })).rejects.toThrow(/did not open a pull request.*api.github.com/);
      expect(calls(tired.gh, "create")).toHaveLength(3);
      expect(tired.waits).toEqual([10, 20]);
      for (const message of REFUSALS) {
        const refused = rig({ plan: { create: failTimes(message, 3) } });
        await expect(openPullRequest({ ...refused.base, unit: "demo", title: "t", body: "b" })).rejects.toThrow(/did not open a pull request/);
        expect(calls(refused.gh, "create")).toHaveLength(1);
        expect(refused.waits).toEqual([]);
      }
    });

    it("does not create again when it cannot see what the failed create did", async () => {
      const { gh, base } = rig({ plan: { create: failTimes(NETWORK, 1), list: [{}, ...failTimes(NETWORK, 5)] } });
      await expect(openPullRequest({ ...base, unit: "demo", title: "t", body: "b", tries: 2 })).rejects.toThrow(/error connecting/);
      expect(calls(gh, "create")).toHaveLength(1);
    });

    it("refuses to pick between several open pull requests", async () => {
      const { base } = rig({ prs: [pr(1), pr(2)] });
      await expect(openPullRequest({ ...base, unit: "demo", title: "t", body: "b" })).rejects.toThrow(/2 pull requests are open/);
    });

    it("fails when gh fails or does not answer with JSON", async () => {
      await expect(openPullRequest({ ...rig({ failList: true }).base, unit: "demo", title: "t", body: "b" })).rejects.toThrow(/gh pr list failed.*HTTP 401/);
      await expect(openPullRequest({ ...rig({ garbage: true }).base, unit: "demo", title: "t", body: "b" })).rejects.toThrow(/did not answer with JSON/);
    });

    it("refuses an invalid unit or base before running gh", async () => {
      const { gh, base } = rig();
      await expect(openPullRequest({ ...base, unit: "A/b", title: "t", body: "b" })).rejects.toThrow(/may use only/);
      await expect(openPullRequest({ ...base, unit: "demo", title: "t", body: "b", base: "--x" })).rejects.toThrow(/plain branch/);
      expect(gh.state().calls).toEqual([]);
    });
  });

  describe("mergePullRequest", () => {
    it("merges with the judged sha and confirms the state from GitHub", async () => {
      const { gh, base } = rig({ prs: [pr(7)] });
      await mergePullRequest({ ...base, number: 7, sha: SHA });
      expect(gh.merges()).toEqual([["pr", "merge", "7", "--merge", "--match-head-commit", SHA]]);
      expect(gh.state().prs[0]?.state).toBe("MERGED");
    });

    it("succeeds without merging again when it is already merged at that sha", async () => {
      const { gh, base } = rig({ prs: [pr(7, "MERGED")] });
      await mergePullRequest({ ...base, number: 7, sha: SHA });
      expect(gh.merges()).toEqual([]);
    });

    it("fails when it was merged at some other sha", async () => {
      const { gh, base } = rig({ prs: [pr(7, "MERGED", NEW)] });
      await expect(mergePullRequest({ ...base, number: 7, sha: SHA })).rejects.toThrow(/merged at b+, not at the judged/);
      expect(gh.merges()).toEqual([]);
    });

    it("refuses when the head is no longer the judged sha, without asking gh to merge", async () => {
      const { gh, base } = rig({ prs: [pr(7, "OPEN", NEW)] });
      await expect(mergePullRequest({ ...base, number: 7, sha: SHA })).rejects.toThrow(/head is b+, not the judged/);
      expect(gh.merges()).toEqual([]);
      expect(gh.state().prs[0]?.state).toBe("OPEN");
    });

    it("refuses when the head moves just before the merge, because GitHub is asked to match the sha", async () => {
      const { gh, base } = rig({ prs: [pr(7)], moveHeadOnMerge: NEW });
      await expect(mergePullRequest({ ...base, number: 7, sha: SHA })).rejects.toThrow(/was not merged at a+: Head branch was modified/);
      expect(gh.merges()).toEqual([["pr", "merge", "7", "--merge", "--match-head-commit", SHA]]);
      expect(gh.state().prs[0]?.state).toBe("OPEN");
    });

    it("does not believe gh's exit code over what GitHub says", async () => {
      const { gh, base } = rig({ prs: [pr(7)], mergeIsNoop: true });
      await expect(mergePullRequest({ ...base, number: 7, sha: SHA })).rejects.toThrow(/gh reported success but the pull request is OPEN/);
      expect(gh.merges()).toHaveLength(1);
    });

    it("retries the reads before and after the merge", async () => {
      const { gh, base, waits } = rig({ prs: [pr(7)], plan: { view: [...failTimes(NETWORK, 2), {}, ...failTimes(NETWORK, 1)] } });
      await mergePullRequest({ ...base, number: 7, sha: SHA });
      expect(gh.state().prs[0]?.state).toBe("MERGED");
      expect(gh.merges()).toHaveLength(1);
      expect(waits).toEqual([10, 20, 10]);
    });

    it("does not retry a read that was refused", async () => {
      const { gh, base } = rig({ prs: [pr(7)], plan: { view: failTimes(REFUSALS[0] as string, 3) } });
      await expect(mergePullRequest({ ...base, number: 7, sha: SHA })).rejects.toThrow(/HTTP 404/);
      expect(calls(gh, "view")).toHaveLength(1);
      expect(gh.merges()).toEqual([]);
    });

    it("merges again only when GitHub still shows the pull request open at the judged sha", async () => {
      const { gh, base, waits } = rig({ prs: [pr(7)], plan: { merge: failTimes(NETWORK, 2) } });
      await mergePullRequest({ ...base, number: 7, sha: SHA });
      expect(gh.state().prs[0]?.state).toBe("MERGED");
      expect(gh.merges()).toEqual(Array.from({ length: 3 }, () => ["pr", "merge", "7", "--merge", "--match-head-commit", SHA]));
      expect(waits).toEqual([10, 20]);
    });

    it("does not merge again when the failed or timed out merge went through", async () => {
      const failed = rig({ prs: [pr(7)], plan: { merge: [{ fail: NETWORK, effect: true }] } });
      await mergePullRequest({ ...failed.base, number: 7, sha: SHA });
      expect(failed.gh.merges()).toHaveLength(1);
      const hung = rig({ prs: [pr(7)], plan: { merge: [{ hang: true, effect: true }] } });
      await mergeTimingOut(hung);
      expect(hung.gh.merges()).toHaveLength(1);
      expect(hung.gh.state().prs[0]?.state).toBe("MERGED");
    });

    it("merges again after a merge that timed out without merging", async () => {
      const lost = rig({ prs: [pr(7)], plan: { merge: [{ hang: true }] } });
      await mergeTimingOut(lost);
      expect(lost.gh.merges()).toHaveLength(2);
      expect(lost.gh.state().prs[0]?.state).toBe("MERGED");
    });

    it("does not merge again after a refusal, or when the head moved meanwhile", async () => {
      const refused = rig({ prs: [pr(7)], plan: { merge: failTimes("HTTP 405: Pull request is not mergeable", 3) } });
      await expect(mergePullRequest({ ...refused.base, number: 7, sha: SHA })).rejects.toThrow(/was not merged at a+: HTTP 405/);
      expect(refused.gh.merges()).toHaveLength(1);
      const moved = rig({ prs: [pr(7)], plan: { merge: [{ fail: NETWORK, head: NEW }] } });
      await expect(mergePullRequest({ ...moved.base, number: 7, sha: SHA })).rejects.toThrow(/was not merged at a+/);
      expect(moved.gh.merges()).toHaveLength(1);
      expect(moved.waits).toEqual([]);
    });

    it("stops merging after the given tries", async () => {
      const { gh, base, waits } = rig({ prs: [pr(7)], plan: { merge: failTimes(NETWORK, 5) } });
      await expect(mergePullRequest({ ...base, number: 7, sha: SHA, tries: 2 })).rejects.toThrow(/was not merged at a+: error connecting/);
      expect(gh.merges()).toHaveLength(2);
      expect(gh.state().prs[0]?.state).toBe("OPEN");
      expect(waits).toEqual([10]);
    });

    it("refuses a pull request that is closed", async () => {
      const { gh, base } = rig({ prs: [pr(7, "CLOSED")] });
      await expect(mergePullRequest({ ...base, number: 7, sha: SHA })).rejects.toThrow(/is CLOSED, not open/);
      expect(gh.merges()).toEqual([]);
    });

    it("fails when the pull request does not exist or gh answers nonsense", async () => {
      await expect(mergePullRequest({ ...rig().base, number: 9, sha: SHA })).rejects.toThrow(/gh pr view failed/);
      await expect(mergePullRequest({ ...rig({ prs: [pr(7)], garbage: true }).base, number: 7, sha: SHA })).rejects.toThrow(/did not answer with JSON/);
    });

    it("accepts only a full lowercase commit sha, and a real pull request number, before running gh", async () => {
      const { gh, base } = rig({ prs: [pr(7)] });
      for (const sha of ["", "abc", "HEAD", SHA.toUpperCase(), `${SHA}0`, SHA.slice(1), `${SHA.slice(1)}g`]) {
        await expect(mergePullRequest({ ...base, number: 7, sha })).rejects.toThrow(/full lowercase commit sha/);
      }
      for (const number of [0, -1, 1.5, Number.NaN]) {
        await expect(mergePullRequest({ ...base, number, sha: SHA })).rejects.toThrow(/positive integer/);
      }
      expect(gh.state().calls).toEqual([]);
    });
  });

  describe("pullRequestUrl", () => {
    it("asks again when the network fails, and tells why", async () => {
      const { base } = rig({ prs: [pr(7)], plan: { view: failTimes(NETWORK, 1) } });
      const told: string[] = [];
      expect(await pullRequestUrl({ ...base, number: 7, onRetry: (why) => told.push(why) })).toBe("https://github.example/acme/app/pull/7");
      expect(told).toEqual([expect.stringContaining("error connecting to api.github.com")]);
    });
  });

  describe("findPullRequest", () => {
    const find = (base: ReturnType<typeof rig>["base"], unit = "demo") => findPullRequest({ ...base, unit });

    it("finds the newest pull request of the branch in any state, however gh orders them", async () => {
      const prs = [pr(3, "CLOSED", NEW), pr(9, "MERGED"), pr(4, "OPEN", NEW, "night/other"), pr(2, "MERGED", NEW), pr(12, "OPEN", NEW, "night/other")];
      const { gh, base } = rig({ prs });
      expect(await find(base)).toEqual({ number: 9, sha: SHA, state: "MERGED" });
      expect(calls(gh, "list")).toEqual([["pr", "list", "--head", "night/demo", "--state", "all", "--json", "number,headRefOid,state", "--limit", "100"]]);
    });

    it("reports each state as it is", async () => {
      for (const state of ["OPEN", "MERGED", "CLOSED"]) {
        expect(await find(rig({ prs: [pr(1, state, NEW)] }).base)).toEqual({ number: 1, sha: NEW, state });
      }
    });

    it("finds nothing for a branch that never had a pull request", async () => {
      expect(await find(rig({ prs: [pr(1, "OPEN", SHA, "night/other")] }).base)).toBeUndefined();
      expect(await find(rig().base, "ghost")).toBeUndefined();
    });

    it("retries a network failure, but not a refusal", async () => {
      const flaky = rig({ prs: [pr(1, "MERGED")], plan: { list: failTimes(NETWORK, 2) } });
      expect(await find(flaky.base)).toEqual({ number: 1, sha: SHA, state: "MERGED" });
      expect(calls(flaky.gh, "list")).toHaveLength(3);
      expect(flaky.waits).toEqual([10, 20]);
      const refused = rig({ plan: { list: failTimes(REFUSALS[1] as string, 3) } });
      await expect(find(refused.base)).rejects.toThrow(/gh auth login/);
      expect(calls(refused.gh, "list")).toHaveLength(1);
    });

    it("fails when gh answers nonsense, or a state it should not", async () => {
      await expect(find(rig({ garbage: true }).base)).rejects.toThrow(/did not answer with JSON/);
      await expect(find(rig({ prs: [pr(1, "DRAFT")] }).base)).rejects.toThrow(/answered with the state DRAFT/);
    });

    it("refuses an invalid unit before running gh", async () => {
      const { gh, base } = rig();
      await expect(find(base, "A/b")).rejects.toThrow(/may use only/);
      expect(gh.state().calls).toEqual([]);
    });
  });
});
