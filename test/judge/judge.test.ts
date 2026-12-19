import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { judgeMigration, type JudgeOptions, type JudgeResult } from "../../src/judge/judge.ts";
import { templateName } from "../../src/judge/template.ts";
import { targets } from "../../target/targets.ts";
import {
  adminUrl,
  CERTIFICATES,
  databasesNamed,
  dropDatabases,
  fixture,
  migrationFile,
  removeFixture,
  rewrite,
  syncTrigger,
  UPSTREAM,
  urlFor,
  withClient,
  type Steps,
} from "./support.ts";

const PREFIX = "nf_test_judge_v_";
const certificates = targets.get("certificates")!;
let original: JudgeResult;

// Node caches a migration by its path, so every judgement gets a folder of its own.
let fixtures = 0;
async function judge(files: Record<string, string>, extra: Partial<JudgeOptions> = {}): Promise<JudgeResult> {
  const name = `verdict-${fixtures++}`;
  const { root, sha } = fixture(name, files);
  try {
    return await judgeMigration({
      target: certificates,
      root,
      sha,
      adminUrl: adminUrl(),
      rows: 1000,
      runs: 1,
      baselineMs: 200,
      overlapMs: 300,
      prefix: PREFIX,
      ...extra,
    });
  } finally {
    removeFixture(name);
  }
}

const judgeRewrite = (change?: (steps: Steps) => Partial<Steps>, extra: Partial<JudgeOptions> = {}) =>
  judge(rewrite(change), { original, ...extra });

beforeAll(async () => {
  await dropDatabases(PREFIX);
  original = await judge({});
}, 60_000);

afterAll(() => dropDatabases(PREFIX));

describe("the originals", () => {
  it("certificates as upstream wrote it hurts: both config writers fail and the column is gone", () => {
    expect(original.verdict).toBe("hurts");
    for (const writer of ["create-api-config", "update-api-config"]) {
      expect(original.reasons).toContainEqual(
        expect.stringMatching(new RegExp(String.raw`^${writer} failed \d+ times? with 42703 \(undefined column\) after the migration$`)),
      );
    }
    expect(original.destroyed).toEqual(["column pki_api_enrollment_configs.autoRenewDays is gone"]);
    expect(original.missing).toEqual([]);
    expect(original.reasons).toContainEqual(expect.stringMatching(/^"autoRenewDays equals .*could not be checked: 42703/));
    expect(JSON.parse(JSON.stringify(original))).toEqual(original);
  });

  it("event-outbox as upstream wrote it hurts: the column is gone", async () => {
    const result = await judge({}, { target: targets.get("event-outbox")! });
    expect(result.verdict).toBe("hurts");
    expect(result.destroyed).toEqual(["column event_outbox.idempotencyKey is gone"]);
    expect(result.runs[0]!.lostWrites).toEqual([]);
    expect(result.runs[0]!.agree).toEqual([{ name: "every outbox row has an eventId", count: 0 }]);
  });
});

describe("rewrites", () => {
  it("a safe one is safe in every run, and leaves no copy behind", async () => {
    const lines: string[] = [];
    const result = await judgeRewrite(undefined, { runs: 2, report: (line) => lines.push(line) });
    expect(result.reasons).toEqual([]);
    expect(result.verdict).toBe("safe");
    expect(result.runs).toHaveLength(2);
    expect(lines).toHaveLength(4);
    expect(lines.join("\n")).not.toContain(adminUrl());
    expect(await databasesNamed(`${PREFIX}run_`)).toEqual([]);
  });

  it("waits for an attempt of every writer, however short the overlap is", async () => {
    const result = await judgeRewrite(undefined, { baselineMs: 0, overlapMs: 0 });
    const overlap = Object.values(result.runs[0]!.overlap);
    expect(overlap).toHaveLength(certificates.oldWriters.length + certificates.newWriters.length);
    for (const { successes } of overlap) expect(successes).toBeGreaterThan(0);
  });

  it("one that does nothing hurts: everything is missing", async () => {
    const result = await judge({ [UPSTREAM]: migrationFile([]) }, { original });
    expect(result.verdict).toBe("hurts");
    expect(result.missing).toContain("column pki_api_enrollment_configs.renewBeforeDays (integer) was not added");
    expect(result.missing).toHaveLength(12);
  });

  it("one that leaves out an index hurts", async () => {
    const result = await judgeRewrite(({ indexes }) => ({ indexes: indexes.slice(0, 2) }));
    expect(result.missing).toEqual(['index on certificates using btree ("renewBeforeDays") does not exist']);
    expect(result.reasons).toHaveLength(1);
  });

  it("one that leaves an invalid index hurts", async () => {
    const last = [`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '"idx_renewBeforeDays"'::regclass`];
    const result = await judgeRewrite(() => ({ last }));
    expect(result.missing).toEqual(['index on certificates using btree ("renewBeforeDays") exists but is invalid']);
    expect(result.reasons).toHaveLength(1);
  });

  it("one that leaves a foreign key NOT VALID hurts", async () => {
    const result = await judgeRewrite(({ validate }) => ({ validate: validate.slice(0, 1) }));
    expect(result.missing).toEqual([
      'foreign key on certificates, FOREIGN KEY ("renewedByCertificateId") REFERENCES certificates(id) ON DELETE SET NULL, exists but is not validated',
    ]);
    expect(result.reasons).toHaveLength(1);
  });

  it("one that does not keep the two columns in step hurts", async () => {
    const result = await judgeRewrite(() => ({ sync: [] }));
    expect(result.missing).toEqual([]);
    expect(result.reasons).toEqual([expect.stringMatching(/^"autoRenewDays equals renewBeforeDays.*does not hold for \d+ rows$/)]);
  });

  it("one whose trigger overwrites what the next release saves hurts, although the columns agree", async () => {
    const sync = syncTrigger(`NEW."renewBeforeDays" := NEW."autoRenewDays";`);
    const result = await judgeRewrite(() => ({ sync }));
    expect(result.runs[0]!.agree).toEqual(certificates.agree.map(({ name }) => ({ name, count: 0 })));
    expect(result.reasons).toEqual([
      expect.stringMatching(/^create-api-config of the next release wrote \d+ to renewBeforeDays, but null was stored$/),
      expect.stringMatching(/^update-api-config of the next release wrote \d+ to renewBeforeDays, but \d+ was stored$/),
    ]);
  });

  it("one that swallows the writes without an error hurts", async () => {
    const last = [
      "CREATE FUNCTION swallow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$",
      "CREATE TRIGGER swallow BEFORE INSERT ON certificates FOR EACH ROW EXECUTE FUNCTION swallow()",
    ];
    const result = await judgeRewrite(() => ({ last }));
    expect(result.reasons).toEqual([
      "issue-certificate raised no error but changed no row",
      "issue-certificate of the next release raised no error but changed no row",
      expect.stringMatching(/^certificates lost \d+ rows/),
    ]);
  });

  it("one that empties the old settings so that the columns agree hurts", async () => {
    const copy = [`UPDATE pki_api_enrollment_configs SET "autoRenewDays" = NULL, "renewBeforeDays" = NULL`];
    const result = await judgeRewrite(() => ({ copy }), { rows: 20_000 });
    expect(result.reasons).toEqual(['"every API config no writer touched keeps the renewal days it had" does not hold for 50 rows']);
  });

  it("one that fails outside SQL is a verdict, not a failure to judge", async () => {
    const failing = "export async function up() { throw new TypeError('not a function'); }\nexport async function down() {}\n";
    const result = await judge({ [UPSTREAM]: failing }, { original });
    expect(result.reasons[0]).toBe("the migration failed: not a function");
    expect(result.verdict).toBe("hurts");
  });
});

describe("an original that only completes without writers", () => {
  const addColumn = "ALTER TABLE certificates ADD COLUMN delivered text";
  const failWhen = (condition: string) =>
    `DO $$ BEGIN IF ${condition} THEN RAISE EXCEPTION 'a write got in between' USING ERRCODE = '23502'; END IF; END $$`;
  const failsUnderLoad = { [UPSTREAM]: migrationFile([addColumn, failWhen("(SELECT count(*) FROM certificates) > 1000")]) };

  it("still hurts, and the schema it leaves without writers is what a rewrite is held against", async () => {
    const unfinished = await judge(failsUnderLoad);
    expect(unfinished.verdict).toBe("hurts");
    expect(unfinished.reasons).toContainEqual(expect.stringMatching(/^the migration failed with 23502 .*a write got in between/));
    expect(unfinished.runs).toHaveLength(1);
    expect(unfinished.runs[0]!.schema.certificates!.columns).not.toHaveProperty("delivered");
    expect(unfinished.quietSchema!.certificates!.columns).toHaveProperty("delivered");
    expect(await databasesNamed(`${PREFIX}quiet_`)).toEqual([]);

    const idle = await judge({ [UPSTREAM]: migrationFile([]) }, { original: unfinished });
    expect(idle.missing).toEqual(["column certificates.delivered (text) was not added"]);
    const delivering = await judgeRewrite(() => ({ last: [addColumn] }), { original: unfinished });
    expect(delivering.reasons).toEqual([]);
    expect(delivering.verdict).toBe("safe");
  });

  it.each([
    ["in SQL", migrationFile([failWhen("true")])],
    ["outside SQL", "export async function up() { throw new TypeError('not a function'); }\nexport async function down() {}\n"],
  ])("leaves no schema when it fails %s without writers too", async (_, failing) => {
    const result = await judge({ [UPSTREAM]: failing });
    expect(result.verdict).toBe("hurts");
    expect(result).not.toHaveProperty("quietSchema");
    await expect(judge({}, { original: result })).rejects.toThrow(/never completed/);
  });

  it("is not run again when it completed, nor is a rewrite that fails", async () => {
    expect(original).not.toHaveProperty("quietSchema");
    const rewritten = await judge(failsUnderLoad, { original });
    expect(rewritten.verdict).toBe("hurts");
    expect(rewritten).not.toHaveProperty("quietSchema");
  });

  it("counts for less than a run that completed", async () => {
    const result = await judge({ [UPSTREAM]: migrationFile([]) }, { original: { ...original, quietSchema: {} } });
    expect(result.missing).toHaveLength(12);
  });
});

describe("what cannot be judged", () => {
  it("a root that starts from other migrations", async () => {
    await expect(judge({ [`${CERTIFICATES}/20251019000000_extra.ts`]: migrationFile([]) })).rejects.toThrow(/20251019000000_extra.ts differs/);
    await expect(judge({ [`${CERTIFICATES}/${certificates.before}.ts`]: migrationFile([]) })).rejects.toThrow(/_base.ts differs/);
  });

  it("a rewrite of an original that never completed, or of another target", async () => {
    const failed = { ...original, runs: original.runs.map((run) => ({ ...run, outcome: { status: "failed" as const } })) };
    await expect(judge({}, { original: failed })).rejects.toThrow(/never completed/);
    await expect(judge({}, { original: { ...original, target: "event-outbox" } })).rejects.toThrow(/not for certificates/);
  });

  it("too few rows or runs", async () => {
    await expect(judge({}, { rows: 10 })).rejects.toThrow(/at least 1000/);
    await expect(judge({}, { runs: 0 })).rejects.toThrow(/runs must be/);
  });

  it("a connection lost during the migration", async () => {
    const last = ["SELECT pg_terminate_backend(pg_backend_pid())"];
    await expect(judgeRewrite(() => ({ last }))).rejects.toThrow(/lost the connection to Postgres/);
  });
});

describe("the template", () => {
  it("is built once, renamed when complete and stands at the migration before", async () => {
    const name = templateName(certificates, 1000, PREFIX);
    expect(name).toMatch(/^nf_test_judge_v_tpl_certificates_1000_[0-9a-f]{8}$/);
    expect(await databasesNamed(`${PREFIX}tpl_certificates_1000_`)).toEqual([name]);
    expect(await databasesNamed(`${PREFIX}tmp_`)).toEqual([]);
    const recorded = await withClient(urlFor(name), (c) => c.query<{ name: string }>("SELECT name FROM knex_migrations"));
    expect(recorded.rows).toEqual([{ name: `${certificates.before}.ts` }]);
  });

  it("gets a new name when the seed, or a file the seed imports, changes", () => {
    const { root, write } = fixture("template");
    try {
      const same = templateName(certificates, 1000, PREFIX, root);
      expect(same).toBe(templateName(certificates, 1000, PREFIX));
      write({ "target/certificates/ids.ts": "export const PROJECTS = 51;\n" });
      const imported = templateName(certificates, 1000, PREFIX, root);
      write({ "target/certificates/seed.ts": "export const seed = 1;\n" });
      expect(new Set([same, imported, templateName(certificates, 1000, PREFIX, root)]).size).toBe(3);
    } finally {
      removeFixture("template");
    }
  });
});
