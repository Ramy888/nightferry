import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { decide, judgeHook, runHook, writeHooksConfig } from "../../src/crew/approve.ts";
import type { Policy } from "../../src/crew/approve.ts";
import { cleanUp, tempDir } from "./support.ts";

afterEach(cleanUp);

const APPROVE = fileURLToPath(new URL("../../src/crew/approve.ts", import.meta.url));

const ALLOW = { behavior: "allow" };
const denied = { behavior: "deny", message: expect.any(String) };

function world() {
  const dir = tempDir();
  const root = join(dir, "work");
  const outside = join(dir, "outside");
  for (const sub of ["target/certificates", "test/target", "src"]) mkdirSync(join(root, sub), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(outside, "secret.txt"), "x");
  symlinkSync(outside, join(root, "target/certificates/leak"));
  symlinkSync(join(root, "package.json"), join(root, "target/certificates/pkg.json"));
  symlinkSync(join(dir, "nowhere", "new.txt"), join(root, "target/certificates/dangling"));
  const policy: Policy = {
    root,
    editable: ["target/certificates/", "test/target/"],
    commands: ["npm test", "npm run typecheck"],
  };
  return { dir, root, outside, policy };
}

const edit = (tool_input: unknown) => ({ capability: "edit", tool_name: "apply_patch", tool_input });
const shell = (command: unknown) => ({ capability: "shell", tool_name: "shell", tool_input: { command } });
const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");

describe("decide: edits", () => {
  it.each<[string, (root: string) => unknown]>([
    ["a path inside a prefix", () => ({ path: "target/certificates/a.ts" })],
    ["a file_path inside a prefix", () => ({ file_path: "test/target/a.test.ts" })],
    ["a new file in folders that do not exist yet", () => ({ path: "test/target/new/deeper/x.test.ts" })],
    ["an absolute path inside the root", (root) => ({ path: join(root, "target/certificates/a.ts") })],
    ["a patch that names only allowed files", () => ({
      patch: patch(
        "*** Update File: target/certificates/a.ts",
        "@@",
        "-a",
        "+b",
        "*** Add File: test/target/b.test.ts",
        "+x",
        "*** Delete File: test/target/old.ts",
        "*** Move to: test/target/moved.ts",
      ),
    })],
    ["a unified diff that names only allowed files", () => ({
      input: "--- a/target/certificates/a.ts\n+++ b/target/certificates/a.ts\n@@\n-a\n+b\n",
    })],
    ["a diff path followed by a timestamp after a tab", () => ({ input: "+++ b/target/certificates/a.ts\t2026-01-01" })],
    ["a path and a patch that agree", () => ({ path: "test/target/a.ts", patch: patch("*** Update File: test/target/a.ts") })],
  ])("allows %s", (_name, input) => {
    const w = world();
    expect(decide(edit(input(w.root)), w.policy)).toEqual(ALLOW);
  });

  it.each<[string, (w: ReturnType<typeof world>) => unknown]>([
    ["a request without any path", () => ({})],
    ["an empty path", () => ({ path: "" })],
    ["a path that is not text", () => ({ path: 7 })],
    ["a patch that names no file", () => ({ patch: "just some words" })],
    ["a path with ../ that leaves the root", () => ({ path: "target/certificates/../../package.json" })],
    ["a path with ../ that stays inside", () => ({ path: "target/certificates/../certificates/a.ts" })],
    ["a leading ../", () => ({ path: "../outside/secret.txt" })],
    ["an absolute path outside the root", () => ({ path: "/etc/passwd" })],
    ["an absolute path in a sibling folder", (w) => ({ path: join(w.outside, "secret.txt") })],
    ["a folder whose name only starts like a prefix", () => ({ path: "target/certificates-evil/a.ts" })],
    ["a folder outside every prefix", () => ({ path: "src/night/night.ts" })],
    ["the root itself", (w) => ({ path: w.root })],
    ["a symlink that leaves the root", () => ({ path: "target/certificates/leak/secret.txt" })],
    ["a new file below a symlink that leaves the root", () => ({ path: "target/certificates/leak/new.txt" })],
    ["a symlink to a file the judge reads", () => ({ path: "target/certificates/pkg.json" })],
    ["a symlink that points nowhere yet", () => ({ path: "target/certificates/dangling" })],
    ["a path with a NUL", () => ({ path: "target/certificates/a\0.ts" })],
    ["a patch with one allowed and one forbidden file", () => ({
      patch: patch("*** Update File: target/certificates/a.ts", "*** Update File: src/night/night.ts"),
    })],
    ["a patch that moves an allowed file onto a forbidden one", () => ({
      patch: patch("*** Update File: target/certificates/a.ts", "*** Move to: package.json"),
    })],
    ["a diff that writes outside", () => ({ input: "--- a/target/certificates/a.ts\n+++ b/src/x.ts\n" })],
    ["a diff whose timestamp hides the real name", () => ({ input: "+++ b/package.json\t2026-01-01" })],
    ["a rename out of the prefix", () => ({ input: "rename from target/certificates/a.ts\nrename to src/a.ts" })],
    ["an allowed path beside a forbidden patch file", () => ({
      path: "test/target/a.ts",
      patch: patch("*** Delete File: .git/config"),
    })],
    ["a patch inside any text field", () => ({ text: patch("*** Add File: src/a.ts") })],
  ])("denies %s", (_name, input) => {
    const w = world();
    expect(decide(edit(input(w)), w.policy)).toEqual(denied);
  });

  it.each([
    "target/certificates/.git/config",
    "target/certificates/.github/workflows/ci.yml",
    "target/certificates/.env",
    "target/certificates/.env.production",
    "target/certificates/.envrc",
    "target/certificates/package.json",
    "target/certificates/tsconfig.json",
    "target/certificates/vitest.config.ts",
    "target/certificates/sonar-project.properties",
    "target/certificates/.GIT/config",
    "target/certificates/Package.JSON",
    "target/certificates/.Github/x.yml",
    "target/certificates/PACKAGE.JSON",
    "target/certificates/TSCONFIG.json",
    "target/certificates/Vitest.Config.TS",
    "target/certificates/SONAR-PROJECT.PROPERTIES",
    "target/certificates/.ENV",
    "target/certificates/.Env.Local",
    "target/certificates/sub/.GITHUB/x.yml",
    "test/target/.Git/HEAD",
  ])("never edits %s, even though a prefix covers it", (path) => {
    const w = world();
    expect(decide(edit({ path }), w.policy)).toEqual(denied);
    expect(decide(edit({ patch: patch(`*** Update File: ${path}`) }), w.policy)).toEqual(denied);
  });

  it.each([
    ["the folder spelled in capitals", "TARGET/CERTIFICATES/a.ts"],
    ["the folder with another case", "Target/Certificates/a.ts"],
    ["the root of the other prefix in capitals", "TEST/target/a.ts"],
  ])("does not widen an editable folder through %s", (_name, path) => {
    const w = world();
    expect(decide(edit({ path }), w.policy)).toEqual(denied);
    expect(decide(edit({ patch: patch(`*** Update File: ${path}`) }), w.policy)).toEqual(denied);
  });

  it("does not trust a prefix that is itself a symlink out of the root", () => {
    const w = world();
    const linked = join(w.dir, "linked");
    mkdirSync(join(linked, "test"), { recursive: true });
    symlinkSync(w.outside, join(linked, "test/target"));
    const policy = { ...w.policy, root: linked };
    expect(decide(edit({ path: "test/target/secret.txt" }), policy)).toEqual(denied);
    expect(decide(edit({ path: join(w.outside, "secret.txt") }), policy)).toEqual(denied);
  });

  it("denies the whole request when a path cannot be resolved", () => {
    const w = world();
    mkdirSync(join(w.root, "test/target/loop"), { recursive: true });
    symlinkSync(join(w.root, "test/target/loop/b"), join(w.root, "test/target/loop/a"));
    symlinkSync(join(w.root, "test/target/loop/a"), join(w.root, "test/target/loop/b"));
    expect(decide(edit({ path: "test/target/loop/a/x" }), w.policy)).toEqual(denied);
  });

  it("says what is allowed when it refuses", () => {
    const w = world();
    const answer = decide(edit({ path: "src/a.ts" }), w.policy);
    expect(answer.behavior).toBe("deny");
    const message = answer.behavior === "deny" ? answer.message : "";
    for (const text of ["target/certificates/", "test/target/", "npm test", "npm run typecheck", ".git", "package.json", "&&"]) {
      expect(message).toContain(text);
    }
  });
});

describe("decide: locked paths", () => {
  function locked() {
    const w = world();
    writeFileSync(join(w.root, "target/certificates/writers.ts"), "x");
    mkdirSync(join(w.root, "target/certificates/frozen/deep"), { recursive: true });
    symlinkSync(join(w.root, "target/certificates/writers.ts"), join(w.root, "target/certificates/alias.ts"));
    symlinkSync(join(w.root, "target/certificates/frozen"), join(w.root, "target/certificates/via"));
    symlinkSync(w.root, join(w.dir, "linked"));
    const policy: Policy = { ...w.policy, locked: ["target/certificates/writers.ts", "target/certificates/frozen/"] };
    return { ...w, policy };
  }

  it.each([
    "target/certificates/writers.ts",
    "target/certificates/./writers.ts",
    "target/certificates//writers.ts",
    "target/certificates/frozen",
    "target/certificates/frozen/a.ts",
    "target/certificates/frozen/deep/new/a.ts",
    "target/certificates/WRITERS.ts",
    "target/certificates/Writers.TS",
    "target/certificates/FROZEN/a.ts",
    "target/certificates/Frozen/Deep/a.ts",
    "TARGET/Certificates/Writers.ts",
  ])("denies an edit of %s", (path) => {
    const w = locked();
    expect(decide(edit({ path }), w.policy)).toEqual(denied);
    expect(decide(edit({ file_path: path }), w.policy)).toEqual(denied);
    expect(decide(edit({ patch: patch(`*** Update File: ${path}`) }), w.policy)).toEqual(denied);
  });

  it("denies the absolute path of a locked file", () => {
    const w = locked();
    expect(decide(edit({ path: join(w.root, "target/certificates/writers.ts") }), w.policy)).toEqual(denied);
  });

  it("denies a locked file reached through a symlink", () => {
    const w = locked();
    expect(decide(edit({ path: "target/certificates/alias.ts" }), w.policy)).toEqual(denied);
    expect(decide(edit({ path: "target/certificates/via/a.ts" }), w.policy)).toEqual(denied);
    expect(decide(edit({ path: "target/certificates/via/deep/new.ts" }), w.policy)).toEqual(denied);
  });

  it("denies a locked file named through a symlink to the worktree", () => {
    const w = locked();
    const policy = { ...w.policy, root: join(w.dir, "linked") };
    expect(decide(edit({ path: "target/certificates/writers.ts" }), policy)).toEqual(denied);
    expect(decide(edit({ path: join(w.root, "target/certificates/writers.ts") }), policy)).toEqual(denied);
    expect(decide(edit({ path: "target/certificates/other.ts" }), policy)).toEqual(ALLOW);
  });

  it.each([
    "target/certificates/other.ts",
    "target/certificates/writers.tsx",
    "target/certificates/writers.ts.bak",
    "target/certificates/frozen-too/a.ts",
    "target/certificates/sub/writers.ts",
    "test/target/writers.ts",
  ])("still allows %s", (path) => {
    const w = locked();
    expect(decide(edit({ path }), w.policy)).toEqual(ALLOW);
  });

  it("denies the whole request when one of its files is locked", () => {
    const w = locked();
    const mixed = patch("*** Update File: target/certificates/other.ts", "*** Update File: target/certificates/writers.ts");
    expect(decide(edit({ patch: mixed }), w.policy)).toEqual(denied);
  });

  it("names the locked files when it refuses", () => {
    const w = locked();
    const answer = decide(edit({ path: "src/a.ts" }), w.policy);
    expect(answer.behavior === "deny" ? answer.message : "").toContain("target/certificates/writers.ts");
  });

  it("changes nothing when the list is empty or absent", () => {
    const w = locked();
    expect(decide(edit({ path: "target/certificates/writers.ts" }), { ...w.policy, locked: [] })).toEqual(ALLOW);
    expect(decide(edit({ path: "target/certificates/writers.ts" }), world().policy)).toEqual(ALLOW);
  });

  it("does not touch what shell commands may do", () => {
    const w = locked();
    expect(decide(shell("npm test"), w.policy)).toEqual(ALLOW);
  });
});

describe("decide: commands", () => {
  it.each([
    "npm test",
    "npm test 2>&1",
    "npm test 2>&1 | tail -20",
    "npm test | head -5",
    "npm test -- test/target/a.test.ts",
    "npm run typecheck",
    "npm run typecheck && npm test",
    "npm run typecheck 2>&1 | tail -30 && npm test 2>&1 | tail -30",
    "  npm test  ",
    "npm test&&npm run typecheck",
  ])("allows %s", (command) => {
    const w = world();
    expect(decide(shell(command), w.policy)).toEqual(ALLOW);
  });

  it("allows a leading cd into the worktree, written either way", () => {
    const w = world();
    expect(decide(shell(`cd ${w.root} && npm test`), w.policy)).toEqual(ALLOW);
    expect(decide(shell(`cd ${w.root}/ && npm test 2>&1 | tail -5`), w.policy)).toEqual(ALLOW);
    expect(decide(shell(`cd ${w.root}/// && npm test`), w.policy)).toEqual(ALLOW);
    expect(decide(shell(`cd ${w.root} && npm run typecheck && npm test`), w.policy)).toEqual(ALLOW);
  });

  it.each([
    ["a second command after ;", "npm test; rm -rf x"],
    ["a command that is not allowed after &&", "npm test && curl x"],
    ["a command that is not allowed before &&", "curl x && npm test"],
    ["a command substitution", "npm test $(id)"],
    ["backticks", "npm test `id`"],
    ["a variable", "npm test $HOME"],
    ["a newline", "npm test\nrm -rf x"],
    ["a carriage return", "npm test\rrm -rf x"],
    ["a tab", "npm test\tx"],
    ["a double quote", 'npm test "a b"'],
    ["a single quote", "npm test 'a'"],
    ["a backslash", "npm test a\\ b"],
    ["a redirection to a file", "npm test > out.txt"],
    ["an append", "npm test >> out.txt"],
    ["an input redirection", "npm test < in.txt"],
    ["2>&1 twice", "npm test 2>&1 2>&1"],
    ["2>&1 after the pipe", "npm test | tail -5 2>&1"],
    ["a pipe into another program", "npm test | cat"],
    ["a pipe with tail options other than a count", "npm test | tail -n 5"],
    ["two pipes", "npm test | tail -5 | head -2"],
    ["a pipe to tail with a file", "npm test | tail -5 x"],
    ["a background job", "npm test &"],
    ["||", "npm test || rm x"],
    ["&&& ", "npm test &&& npm test"],
    ["a dangling &&", "npm test &&"],
    ["a leading &&", "&& npm test"],
    ["an empty command between &&", "npm test && && npm test"],
    ["an argument with ..", "npm test ../x"],
    ["an argument that hides .. in a name", "npm test --a=..b"],
    ["an argument with a character outside the set", "npm test a=b"],
    ["an argument with a glob", "npm test *"],
    ["a command that only starts like an allowed one", "npm testing"],
    ["an allowed command with its words run together", "npm  test"],
    ["a command that is not listed", "rm -rf x"],
    ["an empty command", ""],
    ["only spaces", "   "],
    ["a cd out of the worktree", "cd /tmp && npm test"],
    ["a cd into a folder below the worktree", "cd src && npm test"],
    ["a cd after the first command", "npm test && cd /tmp"],
    ["a second cd", "cd . && cd . && npm test"],
    ["a cd with nothing after it", "cd ."],
    ["a cd joined by ;", "cd .; npm test"],
  ])("denies %s", (_name, command) => {
    const w = world();
    const real = command.replaceAll("cd .", `cd ${w.root}/..`).replace("cd src", `cd ${w.root}/src`);
    expect(decide(shell(real), w.policy)).toEqual(denied);
  });

  it("denies a cd that names the worktree through anything but its own path", () => {
    const w = world();
    expect(decide(shell(`cd ${w.root}/. && npm test`), w.policy)).toEqual(denied);
    expect(decide(shell(`cd ${w.root}/../work && npm test`), w.policy)).toEqual(denied);
  });

  it("denies a cd into a worktree whose path cannot be written safely in a shell", () => {
    const dir = tempDir();
    const root = join(dir, "it's $HOME");
    mkdirSync(root);
    const policy: Policy = { root, editable: ["src/"], commands: ["npm test"] };
    expect(decide(shell(`cd ${root} && npm test`), policy)).toEqual(denied);
    expect(decide(shell("npm test"), policy)).toEqual(ALLOW);
  });

  it.each([[undefined], [7], [["npm test"]]])("denies a command that is not text (%j)", (command) => {
    const w = world();
    expect(decide(shell(command), w.policy)).toEqual(denied);
  });
});

describe("decide: network requests", () => {
  const network = (command: unknown) => ({ capability: "network", tool_name: "shell", tool_input: { command } });

  it.each([
    "npm test",
    "npm test 2>&1 | tail -40",
    "npm run typecheck && npm test",
    "npm test -- test/target/a.test.ts",
  ])("judges %s like a shell command: allowed", (command) => {
    const w = world();
    expect(decide(network(command), w.policy)).toEqual(ALLOW);
    expect(decide(shell(command), w.policy)).toEqual(ALLOW);
  });

  it("allows a cd into the worktree before an allowed command", () => {
    const w = world();
    expect(decide(network(`cd ${w.root} && npm test 2>&1 | tail -40`), w.policy)).toEqual(ALLOW);
  });

  it.each(["curl https://example.test", "npm install", "npm test | cat", "npm test > out.txt", "", "npm test\nnpm test"])(
    "judges %j like a shell command: denied",
    (command) => {
      const w = world();
      expect(decide(network(command), w.policy)).toEqual(denied);
      expect(decide(shell(command), w.policy)).toEqual(denied);
    },
  );

  it("does not say that no network access is allowed", () => {
    const w = world();
    for (const request of [network("curl x"), { capability: "network", tool_input: { url: "https://example.test" } }]) {
      const answer = decide(request, w.policy);
      expect(answer.behavior).toBe("deny");
      expect(answer.behavior === "deny" ? answer.message : "").not.toMatch(/no network access|network access is not allowed/i);
    }
  });

  it("explains that a network request needs a command", () => {
    const w = world();
    const answer = decide({ capability: "network", tool_input: { url: "https://example.test" } }, w.policy);
    expect(answer.behavior === "deny" ? answer.message : "").toContain("names no command");
  });
});

describe("decide: everything else", () => {
  it.each([
    ["network access without a command", { capability: "network", tool_name: "fetch", tool_input: { url: "https://example.test" } }],
    ["network access without input", { capability: "network", tool_name: "fetch" }],
    ["network access with a command that is not text", { capability: "network", tool_name: "shell", tool_input: { command: 7 } }],
    ["network access with a command that is not allowed", { capability: "network", tool_name: "shell", tool_input: { command: "curl https://example.test" } }],
    ["network access with a second command after ;", { capability: "network", tool_name: "shell", tool_input: { command: "npm test; curl x" } }],
    ["network access with a cd out of the worktree", { capability: "network", tool_name: "shell", tool_input: { command: "cd /tmp && npm test" } }],
    ["an unknown capability", { capability: "root", tool_name: "x", tool_input: {} }],
    ["no capability", { tool_name: "x", tool_input: { command: "npm test" } }],
    ["an edit without input", { capability: "edit", tool_name: "x" }],
    ["a shell request without input", { capability: "shell", tool_name: "x", tool_input: "npm test" }],
    ["null", null],
    ["text", "npm test"],
    ["a list", [{ capability: "shell" }]],
  ])("denies %s", (_name, request) => {
    const w = world();
    expect(decide(request, w.policy)).toEqual(denied);
  });

  it.each<[string, (policy: Policy) => unknown]>([
    ["no policy", () => null],
    ["a relative root", (p) => ({ ...p, root: "work" })],
    ["a root that does not exist", (p) => ({ ...p, root: join(p.root, "missing", "deeper") })],
    ["no editable list", (p) => ({ ...p, editable: undefined })],
    ["an empty prefix", (p) => ({ ...p, editable: [""] })],
    ["the root as a prefix", (p) => ({ ...p, editable: ["."] })],
    ["an absolute prefix", (p) => ({ ...p, editable: ["/etc"] })],
    ["a prefix with ..", (p) => ({ ...p, editable: ["target/../.."] })],
    ["a prefix that is not text", (p) => ({ ...p, editable: [3] })],
    ["a command list that is not a list", (p) => ({ ...p, commands: "npm test" })],
    ["an empty command", (p) => ({ ...p, commands: [""] })],
    ["a locked list that is not a list", (p) => ({ ...p, locked: "target/certificates/writers.ts" })],
    ["an empty locked entry", (p) => ({ ...p, locked: [""] })],
    ["the root as a locked entry", (p) => ({ ...p, locked: ["."] })],
    ["an absolute locked entry", (p) => ({ ...p, locked: ["/etc/passwd"] })],
    ["a locked entry with ..", (p) => ({ ...p, locked: ["target/../package.json"] })],
    ["a locked entry that is not text", (p) => ({ ...p, locked: [3] })],
    ["a locked entry with a NUL", (p) => ({ ...p, locked: ["target/a\0b"] })],
    ["a null locked list", (p) => ({ ...p, locked: null })],
  ])("allows nothing under %s", (_name, make) => {
    const w = world();
    const policy = make(w.policy) as Policy;
    expect(decide(shell("npm test"), policy)).toEqual(denied);
    expect(decide(edit({ path: "target/certificates/a.ts" }), policy)).toEqual(denied);
  });
});

describe("runHook", () => {
  function hook() {
    const w = world();
    const policyFile = join(w.dir, "policy.json");
    const logFile = join(w.dir, "approve.log");
    writeFileSync(policyFile, JSON.stringify(w.policy));
    const run = (input: string, now = () => Date.UTC(2026, 0, 2, 3, 4, 5)) => runHook({ input, policyFile, logFile, now });
    const lines = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
    return { ...w, policyFile, logFile, run, lines };
  }
  const reply = (decision: object) => ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });

  it("answers in the shape Tirion reads, and logs one line for each request", () => {
    const h = hook();
    expect(JSON.parse(h.run(JSON.stringify(shell("npm test"))))).toEqual(reply({ behavior: "allow" }));
    expect(JSON.parse(h.run(JSON.stringify(shell("curl x"))))).toEqual(reply({ behavior: "deny", message: expect.any(String) }));
    expect(JSON.parse(h.run(JSON.stringify(edit({ path: "test/target/a.ts" }))))).toEqual(reply({ behavior: "allow" }));

    expect(h.lines()).toEqual([
      { at: "2026-01-02T03:04:05.000Z", event: "PermissionRequest", capability: "shell", tool_name: "shell", command: "npm test", behavior: "allow" },
      {
        at: "2026-01-02T03:04:05.000Z",
        event: "PermissionRequest",
        capability: "shell",
        tool_name: "shell",
        command: "curl x",
        behavior: "deny",
        message: expect.stringContaining("npm test"),
      },
      {
        at: "2026-01-02T03:04:05.000Z",
        event: "PermissionRequest",
        capability: "edit",
        tool_name: "apply_patch",
        paths: ["test/target/a.ts"],
        behavior: "allow",
      },
    ]);
  });

  it("keeps a very long command out of the log in full", () => {
    const h = hook();
    h.run(JSON.stringify(shell(`npm test ${"a".repeat(5000)}`)));
    expect(h.lines()[0].command.length).toBeLessThan(600);
  });

  it.each([
    ["no input", ""],
    ["input that is not JSON", "npm test"],
    ["JSON that is not a request", "[1,2]"],
    ["a request without a capability", "{}"],
    ["a request from an event this hook does not handle", JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Edit" })],
    ["a request that names no event, whatever else it holds", JSON.stringify({ tool_name: "Read", tool_input: {} })],
  ])("denies %s, as a PermissionRequest, and asks for exit code 2", (_name, input) => {
    const h = hook();
    const result = judgeHook({ input, policyFile: h.policyFile, logFile: h.logFile });
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.output).hookSpecificOutput.decision.behavior).toBe("deny");
    expect(h.lines().map((line) => [line.event, line.behavior])).toEqual([["unknown", "deny"]]);
  });

  it("asks for exit code 0 for every request whose event it knows", () => {
    const h = hook();
    const run = (input: unknown) => judgeHook({ input: JSON.stringify(input), policyFile: h.policyFile, logFile: h.logFile }).exitCode;
    expect(run(shell("curl x"))).toBe(0);
    expect(run({ hook_event_name: "PermissionRequest", ...shell("curl x") })).toBe(0);
    expect(run(pre("Edit", { path: "src/x.ts" }))).toBe(0);
    expect(run(pre("Read", { path: "src/x.ts" }))).toBe(0);
  });

  it.each([
    ["a missing policy file", (h: ReturnType<typeof hook>) => rmSync(h.policyFile)],
    ["a policy file that is not JSON", (h: ReturnType<typeof hook>) => writeFileSync(h.policyFile, "{nope")],
    ["a policy that is not a policy", (h: ReturnType<typeof hook>) => writeFileSync(h.policyFile, "[]")],
    ["an empty policy file", (h: ReturnType<typeof hook>) => writeFileSync(h.policyFile, "")],
  ])("denies what would be allowed under %s", (_name, spoil) => {
    const h = hook();
    spoil(h);
    const answer = JSON.parse(h.run(JSON.stringify(shell("npm test"))));
    expect(answer.hookSpecificOutput.decision.behavior).toBe("deny");
  });

  it("denies when the log cannot be written, because an allow nobody can audit is not an allow", () => {
    const h = hook();
    const answer = JSON.parse(runHook({ input: JSON.stringify(shell("npm test")), policyFile: h.policyFile, logFile: h.dir }));
    expect(answer.hookSpecificOutput.decision).toEqual({ behavior: "deny", message: expect.stringContaining("log") });
  });

  it("denies a PermissionRequest that names its event as such, like one that does not", () => {
    const h = hook();
    const answer = JSON.parse(h.run(JSON.stringify({ hook_event_name: "PermissionRequest", ...shell("curl x") })));
    expect(answer).toEqual(reply({ behavior: "deny", message: expect.any(String) }));
    expect(h.lines()[0]).toMatchObject({ event: "PermissionRequest", behavior: "deny" });
  });

  it("uses the real clock when none is given", () => {
    const h = hook();
    const before = Date.now();
    runHook({ input: JSON.stringify(shell("npm test")), policyFile: h.policyFile, logFile: h.logFile });
    expect(Date.parse(h.lines()[0].at)).toBeGreaterThanOrEqual(before);
  });
});

const pre = (tool_name: unknown, tool_input?: unknown) => ({ hook_event_name: "PreToolUse", tool_name, tool_input });

describe("runHook: PreToolUse", () => {
  function hook() {
    const w = world();
    const policyFile = join(w.dir, "policy.json");
    const logFile = join(w.dir, "approve.log");
    writeFileSync(policyFile, JSON.stringify(w.policy));
    const run = (request: unknown) => runHook({ input: JSON.stringify(request), policyFile, logFile, now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
    const lines = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
    return { ...w, policyFile, logFile, run, lines };
  }
  const refusal = {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.any(String) },
  };
  const EDITING = ["Edit", "Write", "MultiEdit", "apply_patch", "create_file", "delete_file", "move_file", "rename", "insert_text", "str_replace", "NotebookEdit", "WRITE", "EDIT_FILE"];

  it.each(EDITING)("refuses %s on a path outside the editable folders, in the PreToolUse form", (tool) => {
    const h = hook();
    expect(JSON.parse(h.run(pre(tool, { path: "src/crew/approve.ts" })))).toEqual(refusal);
    expect(JSON.parse(h.run(pre(tool, { file_path: "package.json" })))).toEqual(refusal);
  });

  it.each(EDITING)("prints nothing for %s on an editable path, and logs it", (tool) => {
    const h = hook();
    expect(h.run(pre(tool, { file_path: "test/target/a.test.ts", content: "x" }))).toBe("");
    expect(h.lines()).toEqual([
      { at: "2026-01-02T03:04:05.000Z", event: "PreToolUse", tool_name: tool, paths: ["test/target/a.test.ts"], behavior: "allow" },
    ]);
  });

  it.each([
    ["an input with no path", { content: "x" }],
    ["an empty input", {}],
    ["a path that is not text", { file_path: 7 }],
    ["no input", undefined],
    ["an input that is not an object", "target/certificates/a.ts"],
  ])("refuses an editing tool with %s", (_name, input) => {
    const h = hook();
    expect(JSON.parse(h.run(pre("Write", input)))).toEqual(refusal);
    expect(h.lines()[0]).toMatchObject({ event: "PreToolUse", tool_name: "Write", behavior: "deny" });
  });

  it("reads the path of a notebook edit, and the files a patch names", () => {
    const h = hook();
    expect(h.run(pre("NotebookEdit", { notebook_path: "test/target/n.ipynb" }))).toBe("");
    expect(JSON.parse(h.run(pre("NotebookEdit", { notebook_path: "src/n.ipynb" })))).toEqual(refusal);
    const allowed = patch("*** Update File: test/target/a.ts", "@@", "-a", "+b");
    const refused = patch("*** Update File: test/target/a.ts", "*** Delete File: package.json");
    expect(h.run(pre("apply_patch", { input: allowed }))).toBe("");
    expect(JSON.parse(h.run(pre("apply_patch", { input: refused })))).toEqual(refusal);
  });

  it("refuses a path that climbs out of the worktree or goes through a symlink, as an edit request would be", () => {
    const h = hook();
    expect(JSON.parse(h.run(pre("Edit", { path: "test/target/../../package.json" })))).toEqual(refusal);
    expect(JSON.parse(h.run(pre("Edit", { path: "target/certificates/leak/secret.txt" })))).toEqual(refusal);
  });

  it.each([
    ["Read", { file_path: "package.json" }],
    ["read_slice", { path: "src/crew/approve.ts" }],
    ["Bash", { command: "git push" }],
    ["Grep", undefined],
    ["TodoWrite", { todos: [{ content: "write the tests", status: "pending" }] }],
    ["todo_write", { todos: [] }],
    ["TodoRead", {}],
  ])("prints nothing for %s, so Tirion's own rules apply", (tool, input) => {
    const h = hook();
    expect(h.run(pre(tool, input))).toBe("");
  });

  it("logs a call to another tool with its name and the start of its command, and no decision", () => {
    const h = hook();
    h.run(pre("Bash", { command: `echo ${"a".repeat(5000)}` }));
    h.run(pre("Read", { file_path: "package.json" }));
    const [bash, read] = h.lines();
    expect(bash).toEqual({
      at: "2026-01-02T03:04:05.000Z",
      event: "PreToolUse",
      tool_name: "Bash",
      command: `echo ${"a".repeat(5000)}`.slice(0, 400),
    });
    expect(read).toEqual({ at: "2026-01-02T03:04:05.000Z", event: "PreToolUse", tool_name: "Read" });
  });

  it("refuses a call that names no tool", () => {
    const h = hook();
    expect(JSON.parse(h.run(pre(undefined, { path: "test/target/a.ts" })))).toEqual(refusal);
    expect(JSON.parse(h.run(pre(7, {})))).toEqual(refusal);
  });

  it.each([
    ["a missing policy file", (h: ReturnType<typeof hook>) => rmSync(h.policyFile)],
    ["a policy file that is not JSON", (h: ReturnType<typeof hook>) => writeFileSync(h.policyFile, "{nope")],
    ["a policy that is not a policy", (h: ReturnType<typeof hook>) => writeFileSync(h.policyFile, "[]")],
  ])("refuses every tool, in the PreToolUse form, under %s", (_name, spoil) => {
    const h = hook();
    spoil(h);
    expect(JSON.parse(h.run(pre("Edit", { path: "test/target/a.ts" })))).toEqual(refusal);
    expect(JSON.parse(h.run(pre("Bash", { command: "ls" })))).toEqual(refusal);
  });

  it("refuses when the log cannot be written, even for a tool it would leave alone", () => {
    const h = hook();
    const input = JSON.stringify(pre("Read", { file_path: "package.json" }));
    expect(JSON.parse(runHook({ input, policyFile: h.policyFile, logFile: h.dir }))).toEqual(refusal);
  });

  it("does as a child process what it does in the program: the form of the event, and the exit code", () => {
    const w = world();
    const file = writeHooksConfig({ dir: join(w.dir, "hooks"), policy: w.policy, logFile: join(w.dir, "logs", "approve.log") });
    const command: string = JSON.parse(readFileSync(file, "utf8")).hooks.PreToolUse[0].hooks[0].command;
    const ask = (input: string) => spawnSync("bash", ["-c", command], { input, encoding: "utf8" });
    const refused = ask(JSON.stringify(pre("Edit", { path: "package.json" })));
    expect(refused.status).toBe(0);
    expect(JSON.parse(refused.stdout)).toEqual(refusal);
    const allowed = ask(JSON.stringify(pre("Edit", { path: "test/target/a.ts" })));
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).toBe("");
    const unknown = ask("not json");
    expect(unknown.status).toBe(2);
    expect(JSON.parse(unknown.stdout).hookSpecificOutput).toEqual({
      hookEventName: "PermissionRequest",
      decision: { behavior: "deny", message: expect.any(String) },
    });
    const other = ask(JSON.stringify({ hook_event_name: "Stop" }));
    expect(other.status).toBe(2);
  });
});

describe("writeHooksConfig", () => {
  function written(dirName = "hooks") {
    const w = world();
    const dir = join(w.dir, dirName);
    const logFile = join(w.dir, "logs", "approve.log");
    const file = writeHooksConfig({ dir, policy: w.policy, logFile });
    const config = JSON.parse(readFileSync(file, "utf8"));
    return { ...w, dir, logFile, file, config, entry: config.hooks.PermissionRequest[0].hooks[0] };
  }
  /** Runs the hook command the way Tirion does: through bash, with the request on stdin. */
  const ask = (command: string, input: string) => spawnSync("bash", ["-c", command], { input, encoding: "utf8" });

  it("writes a hooks file with one hook for PreToolUse and one for PermissionRequest, outside the worktree, and returns its path", () => {
    const h = written();
    expect(h.file.startsWith(`${h.dir}/`)).toBe(true);
    expect(h.file.startsWith(h.root)).toBe(false);
    const registered = (id: string) => [{ hooks: [{ id, shell: "bash", command: expect.any(String) }] }];
    expect(h.config).toEqual({
      hooks: {
        PreToolUse: registered("nightferry-approve-pretooluse"),
        PermissionRequest: registered("nightferry-approve-permissionrequest"),
      },
    });
    expect(h.config.hooks.PreToolUse[0].hooks[0].command).toBe(h.config.hooks.PermissionRequest[0].hooks[0].command);
    expect(JSON.parse(readFileSync(join(h.dir, "approve-policy.json"), "utf8"))).toEqual(h.policy);
  });

  it("gives every hook in the file its own id, because Tirion runs only one of two that share an id", () => {
    const h = written();
    const ids: string[] = Object.values<{ hooks: { id: string }[] }[]>(h.config.hooks).flatMap((groups) =>
      groups.flatMap((group) => group.hooks.map((hook) => hook.id)),
    );
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("makes a command that runs this very file under node, and decides", () => {
    const h = written();
    const allowed = ask(h.entry.command, JSON.stringify(shell("npm test")));
    expect(allowed.status).toBe(0);
    expect(JSON.parse(allowed.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
    });
    const refused = ask(h.entry.command, JSON.stringify(shell("npm test; rm -rf x")));
    expect(JSON.parse(refused.stdout).hookSpecificOutput.decision.behavior).toBe("deny");
    const edited = ask(h.entry.command, JSON.stringify(edit({ path: "../outside/secret.txt" })));
    expect(JSON.parse(edited.stdout).hookSpecificOutput.decision.behavior).toBe("deny");
    expect(readFileSync(h.logFile, "utf8").split("\n").filter(Boolean)).toHaveLength(3);
  });

  it("survives paths with spaces and quotes", () => {
    const h = written(`hooks with 'quotes' and "more" $HOME`);
    const answer = ask(h.entry.command, JSON.stringify(shell("npm test")));
    expect(JSON.parse(answer.stdout).hookSpecificOutput.decision.behavior).toBe("allow");
    expect(existsSync(h.logFile)).toBe(true);
  });

  it.each([
    ["input that is not JSON", "npm test"],
    ["no input at all", ""],
  ])("denies on %s, as a child process, with exit code 2", (_name, input) => {
    const h = written();
    const answer = ask(h.entry.command, input);
    expect(answer.status).toBe(2);
    expect(JSON.parse(answer.stdout).hookSpecificOutput.decision.behavior).toBe("deny");
  });

  it("denies when its policy file was damaged or removed", () => {
    const h = written();
    const policyFile = join(h.dir, "approve-policy.json");
    writeFileSync(policyFile, "{broken");
    expect(JSON.parse(ask(h.entry.command, JSON.stringify(shell("npm test"))).stdout).hookSpecificOutput.decision.behavior).toBe("deny");
    rmSync(policyFile);
    expect(JSON.parse(ask(h.entry.command, JSON.stringify(shell("npm test"))).stdout).hookSpecificOutput.decision.behavior).toBe("deny");
  });

  it("denies when the log cannot be written", () => {
    const h = written();
    const broken = h.entry.command.replace(h.logFile.replaceAll("'", "'\\''"), h.dir);
    expect(broken).not.toBe(h.entry.command);
    const answer = ask(broken, JSON.stringify(shell("npm test")));
    expect(JSON.parse(answer.stdout).hookSpecificOutput.decision.behavior).toBe("deny");
  });

  it("denies, and does not crash, when it is started without its arguments", () => {
    const bare = spawnSync(process.execPath, [APPROVE], { input: JSON.stringify(shell("npm test")), encoding: "utf8" });
    expect(bare.status).toBe(0);
    expect(JSON.parse(bare.stdout).hookSpecificOutput.decision.behavior).toBe("deny");
  });

  it("does nothing when another program only imports it", () => {
    const h = written();
    const imported = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(`file://${APPROVE}`)})`],
      { input: JSON.stringify(shell("npm test")), encoding: "utf8" },
    );
    expect(imported.status).toBe(0);
    expect(imported.stdout).toBe("");
    expect(existsSync(h.logFile)).toBe(false);
  });

  it("refuses to put the files inside the worktree, where committing the work would pick them up", () => {
    const w = world();
    const outsideLog = join(w.dir, "approve.log");
    expect(() => writeHooksConfig({ dir: join(w.root, ".hooks"), policy: w.policy, logFile: outsideLog })).toThrow(/outside the worktree/);
    expect(() => writeHooksConfig({ dir: join(w.dir, "hooks"), policy: w.policy, logFile: join(w.root, "approve.log") })).toThrow(/outside the worktree/);
    expect(() => writeHooksConfig({ dir: join(w.root, "target/certificates/leak/x"), policy: w.policy, logFile: outsideLog })).not.toThrow();
    expect(existsSync(join(w.root, ".hooks"))).toBe(false);
  });

  it("refuses a policy that would deny everything", () => {
    const w = world();
    expect(() =>
      writeHooksConfig({ dir: join(w.dir, "hooks"), policy: { ...w.policy, root: "work" }, logFile: join(w.dir, "approve.log") }),
    ).toThrow(/policy/);
    expect(existsSync(join(w.dir, "hooks"))).toBe(false);
  });
});
