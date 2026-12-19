import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { main } from "../../src/judge/main.ts";
import { adminUrl, dropDatabases, fixture, FIXTURES, migrationFile, removeFixture, REPOSITORY, UPSTREAM, type Fixture } from "./support.ts";

const PREFIX = "nf_test_judge_c_";
const NAME = "command";
const CHILD = fileURLToPath(new URL("child.ts", import.meta.url));
mkdirSync(FIXTURES, { recursive: true });
const folder = mkdtempSync(join(FIXTURES, "results-"));
const outside = mkdtempSync(join(tmpdir(), "nightferry-judge-"));
const out = join(folder, "result.json");
let repo: Fixture;

beforeAll(() => dropDatabases(PREFIX));
beforeEach(() => {
  repo = fixture(NAME);
  rmSync(out, { force: true });
});
afterAll(async () => {
  removeFixture(NAME);
  for (const made of [folder, outside]) rmSync(made, { recursive: true, force: true });
  await dropDatabases(PREFIX);
});

const argumentsFor = (sha: string, ...more: string[]) => [
  ...["--target", "certificates", "--root", repo.root, "--sha", sha, "--out", out],
  ...["--rows", "1000", "--runs", "1"],
  ...more,
];

async function inProcess(args: string[], env: NodeJS.ProcessEnv = { NIGHTFERRY_DATABASE_URL: adminUrl() }) {
  const printed: string[] = [];
  const errors: string[] = [];
  const code = await main(args, env, {
    prefix: PREFIX,
    baselineMs: 200,
    overlapMs: 300,
    now: () => new Date("2026-01-02T03:04:05Z"),
    print: (line) => printed.push(line),
    printError: (line) => errors.push(line),
  });
  return { code, printed, errors };
}

const asProcess = (sha: string, ...more: string[]) =>
  spawnSync(process.execPath, [CHILD, ...argumentsFor(sha, ...more)], {
    encoding: "utf8",
    env: { ...process.env, NIGHTFERRY_DATABASE_URL: adminUrl() },
  });

const refuse = async (args: string[], reason: RegExp, env?: NodeJS.ProcessEnv) => {
  const { code, errors } = await inProcess(args, env);
  expect(code).toBe(1);
  expect(errors).toEqual([expect.stringMatching(reason)]);
};

describe("the judge command", () => {
  it("writes the result with the sha and the times, and exits 0 although the verdict is hurts", async () => {
    const { code, printed, errors } = await inProcess(argumentsFor(repo.sha));
    expect({ code, errors }).toEqual({ code: 0, errors: [] });
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({
      sha: repo.sha,
      startedAt: "2026-01-02T03:04:05.000Z",
      finishedAt: "2026-01-02T03:04:05.000Z",
      target: "certificates",
      rows: 1000,
      verdict: "hurts",
    });
    expect(readdirSync(folder)).toEqual(["result.json"]);
    expect(printed.join("\n")).not.toContain(adminUrl());
  });

  it("loads a second version of the same file judged right after the first, against the first's result", () => {
    repo.write({ [UPSTREAM]: migrationFile(["ALTER TABLE certificates ADD COLUMN first_version text"]) });
    expect(asProcess(repo.commit()).status).toBe(0);
    const original = join(folder, "original.json");
    writeFileSync(original, readFileSync(out));
    repo.write({ [UPSTREAM]: migrationFile(["ALTER TABLE certificates ADD COLUMN second_version text"]) });
    const second = repo.commit();
    const child = asProcess(second, "--original", original);
    rmSync(original);

    expect(child.status).toBe(0);
    const result = JSON.parse(readFileSync(out, "utf8"));
    expect(result).toMatchObject({ sha: second, missing: ["column certificates.first_version (text) was not added"] });
    expect(Object.keys(result.runs[0].schema.certificates.columns)).toContain("second_version");
  });

  it("does not let a migration end the process with success", () => {
    repo.write({ [UPSTREAM]: "export async function up() { process.exit(0); }\nexport async function down() {}\n" });
    const { status, stderr } = asProcess(repo.commit());
    expect(status).toBe(1);
    expect(stderr).toContain("ended before a result was written");
    expect(existsSync(out)).toBe(false);
  });

  it("refuses a wrong sha and leaves no earlier result behind", async () => {
    writeFileSync(out, "a result from before");
    await refuse(argumentsFor("0".repeat(40)), /the root is at [0-9a-f]{40}, not at 0{40}/);
    expect(existsSync(out)).toBe(false);
  });

  it("refuses a root with changed, untracked, ignored or hidden files", async () => {
    repo.write({ [UPSTREAM]: migrationFile([]) });
    await refuse(argumentsFor(repo.sha), /not as committed: .*auto-renewal.ts/);

    repo.git("update-index", "--assume-unchanged", UPSTREAM);
    await refuse(argumentsFor(repo.sha), /overlook changes in the root: .*auto-renewal.ts/);
    repo.git("update-index", "--no-assume-unchanged", UPSTREAM);
    repo.git("checkout", "--", UPSTREAM);

    repo.write({ "src/new.ts": "" });
    await refuse(argumentsFor(repo.sha), /not as committed: src\/new.ts/);
    repo.write({ ".git/info/exclude": "new.ts\n" });
    await refuse(argumentsFor(repo.sha), /not as committed: src\/new.ts/);
  });

  it("refuses a root changed while it was judged", () => {
    const change = 'writeFileSync(new URL("../late.ts", import.meta.url), "");';
    repo.write({
      [UPSTREAM]: `import { writeFileSync } from "node:fs";\nexport async function up() { ${change} }\nexport async function down() {}\n`,
    });
    const { status, stderr } = asProcess(repo.commit());
    expect(status).toBe(1);
    expect(stderr).toMatch(/not as committed: target\/certificates\/late.ts/);
    expect(existsSync(out)).toBe(false);
  });

  it("refuses a folder that is not the top of a checkout", async () => {
    const inner = argumentsFor(repo.sha, "--root", join(repo.root, "target"));
    await refuse(inner, /not the top folder of a git checkout/);
  });

  it("refuses bad arguments in one line", async () => {
    await refuse([], /--target, --root, --sha and --out are all needed/);
    await refuse(argumentsFor("abc"), /full lowercase commit sha/);
    await refuse(argumentsFor(repo.sha, "--rows", "1e3"), /--rows must be a positive whole number/);
    await refuse(argumentsFor(repo.sha, "--target", "other"), /no target named "other"; there is certificates, event-outbox/);
    await refuse(argumentsFor(repo.sha, "--nonsense"), /nonsense/);
  });

  it("refuses an --out or --original outside its folders, and leaves the file there alone", async () => {
    const victim = join(outside, "victim.json");
    writeFileSync(victim, "keep me");
    const paths = [
      victim,
      join(outside, "missing/result.json"),
      `${folder}/${relative(folder, victim)}`,
      join(REPOSITORY, "result.json"),
      join(REPOSITORY, ".nightferry-other/result.json"),
      join(REPOSITORY, "runs-other/result.json"),
      `${REPOSITORY}runs/../result.json`,
    ];
    for (const path of paths) {
      await refuse(argumentsFor(repo.sha, "--out", path), /--out must be below .*\.nightferry or .*runs$/);
      await refuse(argumentsFor(repo.sha, "--original", path), /--original must be below .*\.nightferry or .*runs$/);
    }
    expect(readFileSync(victim, "utf8")).toBe("keep me");
  });

  it("refuses a link that leads outside, whether or not what it leads to exists", async () => {
    const victim = join(outside, "victim.json");
    writeFileSync(victim, "keep me");
    const links = mkdtempSync(join(folder, "links-"));
    symlinkSync(outside, join(links, "folder"));
    symlinkSync(victim, join(links, "file.json"));
    symlinkSync(join(outside, "absent.json"), join(links, "dangling.json"));
    for (const path of ["folder/victim.json", "folder/new/deeper/result.json", "file.json", "dangling.json"]) {
      await refuse(argumentsFor(repo.sha, "--out", join(links, path)), /--out .*link/);
      await refuse(argumentsFor(repo.sha, "--original", join(links, path)), /--original .*link/);
    }
    await refuse(argumentsFor(repo.sha, "--root", join(links, "folder")), /--root .*link/);
    rmSync(links, { recursive: true });
    expect(readFileSync(victim, "utf8")).toBe("keep me");
    expect(readdirSync(outside)).toEqual(["victim.json"]);
  });

  it("refuses an --out or --original that is not a .json file, and leaves it alone", async () => {
    const notes = join(folder, "notes.txt");
    writeFileSync(notes, "keep me");
    await refuse(argumentsFor(repo.sha, "--out", notes), /--out must be a \.json file/);
    await refuse(argumentsFor(repo.sha, "--original", notes), /--original must be a \.json file/);
    expect(readFileSync(notes, "utf8")).toBe("keep me");
    rmSync(notes);
  });

  it("judges only its own checkout or a folder below its .nightferry", async () => {
    for (const root of [outside, join(REPOSITORY, "src"), join(REPOSITORY, ".."), join(REPOSITORY, "runs/checkout")]) {
      await refuse(argumentsFor(repo.sha, "--root", root), /--root must be below .*\.nightferry$/);
    }
    await refuse(argumentsFor("0".repeat(40), "--root", REPOSITORY), /the root is at [0-9a-f]{40}, not at 0{40}/);
  });

  it("creates the folder of the result when it is missing", async () => {
    const nested = join(folder, "new/deeper/result.json");
    const { code, errors } = await inProcess(argumentsFor(repo.sha, "--out", nested));
    expect({ code, errors }).toEqual({ code: 0, errors: [] });
    expect(JSON.parse(readFileSync(nested, "utf8"))).toMatchObject({ sha: repo.sha });
    rmSync(join(folder, "new"), { recursive: true });
  });

  it("runs as plain `node src/judge/main.ts`", () => {
    const entry = fileURLToPath(new URL("../../src/judge/main.ts", import.meta.url));
    const { status, stderr } = spawnSync(process.execPath, [entry], { encoding: "utf8" });
    expect(status).toBe(1);
    expect(stderr).toBe("judge: --target, --root, --sha and --out are all needed\n");
  });

  it("refuses an original it cannot read", async () => {
    const original = join(folder, "original.json");
    await refuse(argumentsFor(repo.sha, "--original", original), /--original is not a readable result of the judge \(ENOENT\)/);
    writeFileSync(original, "{}");
    await refuse(argumentsFor(repo.sha, "--original", original), /--original is not a readable result/);
    writeFileSync(original, JSON.stringify({ target: "certificates", runs: [], quietSchema: { certificates: {} } }));
    await refuse(argumentsFor(repo.sha, "--original", original), /--original is not a readable result/);
    rmSync(original);
  });

  it("holds a rewrite against the quiet schema of an original that never completed", async () => {
    const original = join(folder, "original.json");
    const wanted = { oid: 1, columns: {}, indexes: [], constraints: [], triggers: [] };
    writeFileSync(original, JSON.stringify({ target: "certificates", runs: [], quietSchema: { wanted } }));
    const { code, errors } = await inProcess(argumentsFor(repo.sha, "--original", original));
    rmSync(original);
    expect({ code, errors }).toEqual({ code: 0, errors: [] });
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({ missing: ["table wanted was not created"] });
  });

  it("says so without the URL when there is no database or it cannot be reached", async () => {
    await refuse(argumentsFor(repo.sha), /NIGHTFERRY_DATABASE_URL is not set/, {});
    const env = { NIGHTFERRY_DATABASE_URL: "postgres://nobody:hidden@127.0.0.1:1/none" };
    const { code, errors } = await inProcess(argumentsFor(repo.sha), env);
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("ECONNREFUSED");
    expect(errors.join("\n")).not.toContain("hidden");
  });
});
