import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { main } from "../../src/crew/main.ts";
import type { NightSettings } from "../../src/crew/main.ts";
import type { Target } from "../../src/judge/target.ts";
import type { FetchLike } from "../../src/sonar/gate.ts";
import { makeFakeGh, makeFakeTirion, makeFixture } from "./support.ts";
import type { FakeGh, FakeTirion, TirionStep } from "./support.ts";

export const CHANGE = "target/demo/migrations/2_change.ts";
export const APP = "target/demo/src/app.ts";
export const ORIGINAL = 'export const up = (db) => db.raw(`ALTER TABLE "items"\n  RENAME COLUMN "a" TO "b"`);\n';
/** What the fake judge looks for in the migration to call it safe. */
export const SAFE = "// SAFE\n";

const demo: Target = {
  name: "demo",
  migrations: "target/demo/migrations",
  before: "1_base",
  migration: "2_change",
  seed: async () => {},
  rows: 1000,
  oldWriters: [{ name: "insert-item", sql: 'insert into "items" ("a") values ($1)' }],
  newWriters: [],
  agree: [],
};

const JUDGE = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
const text = { type: "string" };
const { values } = parseArgs({ options: { target: text, root: text, sha: text, out: text, original: text, rows: text } });
appendFileSync(process.env.NF_PROBE, JSON.stringify({ who: "judge", original: values.original !== undefined, env: Object.keys(process.env) }) + "\\n");
const source = readFileSync(values.root + "/${CHANGE}", "utf8");
if (source.includes("NO VERDICT")) { console.error("judge: lost the database"); process.exit(1); }
const safe = source.includes("SAFE");
writeFileSync(values.out, JSON.stringify({
  sha: values.sha, target: values.target, rows: Number(values.rows ?? 1000), verdict: safe ? "safe" : "hurts",
  reasons: safe ? [] : ["insert-item was blocked for 2100 ms, seen in " + values.root],
  blockedMs: safe ? 12 : 2100, boundMs: 250, runs: [],
}));
`;

const TESTS = `
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(process.env.NF_PROBE, JSON.stringify({ who: "tests", env: Object.keys(process.env) }) + "\\n");
if (readFileSync("${CHANGE}", "utf8").includes("BROKEN")) {
  console.log(" FAIL  test/target/demo.test.ts > keeps both columns");
  console.log("   × keeps both columns 3ms");
  console.log("src/app.ts(1,7): error TS2322: Type mismatch");
  console.log("Tests: 1 FAIL in 3 × 2 runs");
  process.exit(1);
}
`;

/** Plain data, so that a test can hand it to a process of its own. */
export interface World {
  dir: string;
  repo: string;
  remote: string;
  night: string;
  gitEnv: NodeJS.ProcessEnv;
  judge: string;
  gh: { command: string; env: NodeJS.ProcessEnv };
  tirion: string;
  /** What each tool is called with next; the last one is repeated. */
  models: Record<string, object[]>;
  /** The gate's status for each sha in the order they are first asked about; then OK. */
  gate: string[];
}

export const PLAN = {
  risks: [{ statement: 'ALTER TABLE "items" RENAME COLUMN "a" TO "b"', lock: "ACCESS EXCLUSIVE", blocks: "all writes", why: "it waits" }],
  breaksRunningApp: [{ writer: "insert-item", reason: "column a is gone" }],
  approach: "Add b and keep both in step.",
};
const PASS = { findings: [], verdict: "pass" };
export const SUMMARY = { summary: "Read the list below before you decide." };

export interface NightRig {
  world: World;
  gh: FakeGh;
  tirion: FakeTirion;
  git(...args: string[]): string;
  log(): string;
  evidence<T = Record<string, unknown>>(name: string): T;
  evidenceFile(name: string): string;
  report(): string;
  /** Everything under `runs/`, as one text. */
  published(): string;
  probes(): { who: string; original?: boolean; env: string[] }[];
  run(args?: string[], settings?: NightSettings): Promise<number>;
}

function write(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}

let nights = 0;

/** A night name no other test shares: Tirion's session, and so its process, is found by it. */
const freshNight = (): string => `${(process.pid % 46_656).toString(36)}${(Date.now() % 2_176_782_336).toString(36)}${(nights++).toString(36)}`.slice(0, 12);

export function openNightRig(original = ORIGINAL): NightRig {
  const fx = makeFixture();
  write(fx.repo, {
    ".gitignore": ".nightferry/\nruns/\n",
    "package.json": JSON.stringify({ private: true, scripts: { typecheck: "node --version", test: "node tests.mjs" } }),
    "tests.mjs": TESTS,
    "sonar-project.properties": "sonar.projectKey=acme_app\n",
    "target/demo/migrations/1_base.ts": "export const up = 1;\n",
    [CHANGE]: original,
    [APP]: "export const column = 'a';\n",
    "target/demo/writers.ts": "export const writers = 1;\n",
  });
  fx.git(fx.repo, "add", "-A");
  fx.git(fx.repo, "commit", "-q", "-m", "Add the demo");
  fx.git(fx.repo, "push", "-q", "origin", "main");
  const gh = makeFakeGh(fx.dir, { remote: fx.remote });
  const tirion = makeFakeTirion(fx.dir);
  write(fx.dir, { "judge.mjs": JUDGE, probes: "" });
  process.env["NF_PROBE"] = join(fx.dir, "probes");
  process.env["TIRION_FAKE_STATE"] = tirion.env["TIRION_FAKE_STATE"];
  const world: World = {
    dir: fx.dir,
    repo: fx.repo,
    remote: fx.remote,
    night: freshNight(),
    gitEnv: fx.env,
    judge: join(fx.dir, "judge.mjs"),
    gh: { command: gh.command, env: gh.env },
    tirion: tirion.command,
    models: {},
    gate: [],
  };
  const runs = join(fx.repo, "runs", world.night);
  const evidenceFile = (name: string) => join(runs, `${world.night}-demo`, `${name}.json`);
  return {
    world,
    gh,
    tirion,
    git: (...args) => fx.git(fx.repo, ...args).trim(),
    log: () => readFileSync(join(runs, "night.log"), "utf8"),
    evidenceFile,
    report: () => readFileSync(join(runs, "report.md"), "utf8"),
    evidence: <T>(name: string) => JSON.parse(readFileSync(evidenceFile(name), "utf8")) as T,
    published: () =>
      readdirSync(runs, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
        .join("\n"),
    probes: () => readFileSync(join(fx.dir, "probes"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    run: (args = [], settings = {}) => runWorld(world, args, settings),
  };
}

/** Steps of the fake Tirion that write the migration and the app. */
export const writes = (migration: string, more: Record<string, string> = {}): TirionStep => ({ files: { [CHANGE]: migration, ...more } });

function fakeSonar(world: World): FetchLike {
  const statuses = new Map<string, string>();
  const plan = [...world.gate];
  return async (url) => {
    const { pathname } = new URL(url);
    const branch = `refs/heads/night/${world.night}-demo`;
    const sha = execFileSync("git", ["rev-parse", branch], { cwd: world.remote, encoding: "utf8" }).trim();
    const answer = (body: unknown) => new Response(JSON.stringify(body));
    if (pathname.endsWith("/list")) return answer({ pullRequests: [{ key: "1", commit: { sha } }] });
    if (pathname.endsWith("/search")) {
      return answer({ issues: [{ key: "i", rule: "typescript:S2871", component: `acme_app:${APP}`, line: 1, message: "Give a comparator" }] });
    }
    if (!statuses.has(sha)) statuses.set(sha, plan.shift() ?? "OK");
    const conditions = [{ status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "41" }];
    return answer({ projectStatus: { status: statuses.get(sha), conditions } });
  };
}

export function runWorld(world: World, args: string[], settings: NightSettings): Promise<number> {
  const queues: Record<string, object[]> = { file_plan: [PLAN], hand_to_tirion: [{ instructions: "Add b, then a trigger." }], file_review: [PASS], file_summary: [SUMMARY], ...world.models };
  const provider = functionModel({
    id: "scripted",
    respond: (request) => {
      const name = request.tools?.[0]?.name ?? "";
      const queue = queues[name]!;
      const given = queue.length > 1 ? queue.shift()! : queue[0]!;
      writeFileSync(join(world.dir, `${name}.input`), JSON.stringify(request.messages));
      return { toolCalls: [{ id: `call-${request.messages.length}`, name, arguments: given as never }] };
    },
  });
  let clock = 0;
  return main(["--night", world.night, "--targets", "demo", ...args], process.env, {
    repo: world.repo,
    targets: new Map([["demo", demo]]),
    model: () => ({ provider, answeredBy: () => "scripted-model" }),
    check: async () => true,
    tableSizes: async () => ({ items: 1000 }),
    judge: [process.execPath, world.judge],
    tirion: { command: world.tirion, resumes: 0 },
    git: { env: world.gitEnv },
    gh: { gh: world.gh.command, env: world.gh.env, tries: 1 },
    gate: { fetch: fakeSonar(world), now: () => clock, sleep: async (ms) => void (clock += ms) },
    orphan: { pollMs: 20 },
    timing: { recoverStaleAfterMs: 300 },
    echo: () => {},
    ...settings,
  });
}

/** The last messages a tool's model was shown. */
export function shownTo(world: World, tool: string): string {
  const file = join(world.dir, `${tool}.input`);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { content: string }[]).map(({ content }) => content).join("\n") : "";
}
