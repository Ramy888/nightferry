import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { judgeMigration, type JudgeOptions, type JudgeResult } from "../../src/judge/judge.ts";
import { targets } from "../../target/targets.ts";
import { adminUrl, dropDatabases, fixture, removeFixture, type Fixture } from "./support.ts";

const PREFIX = "nf_test_judge_new_";
const ORIGINALS = "new-originals";
let originals: Fixture;

const judge = (name: string, extra: Partial<JudgeOptions> = {}): Promise<JudgeResult> =>
  judgeMigration({
    target: targets.get(name)!,
    root: originals.root,
    sha: originals.sha,
    adminUrl: adminUrl(),
    rows: 1000,
    runs: 1,
    baselineMs: 200,
    overlapMs: 300,
    prefix: PREFIX,
    ...extra,
  });

const failingWriters = ({ runs }: JudgeResult) =>
  runs.flatMap(({ writers, overlap }) =>
    [...Object.entries(writers), ...Object.entries(overlap)].filter(([, { errors }]) => Object.keys(errors).length > 0),
  );

interface SafeRewrite {
  /** Adds the column and the trigger that fills it, in one transaction. */
  expand: string[];
  /** Fills one batch of old rows; sent until it changes none. */
  batch: string;
  /** Makes the column required, each statement in a transaction of its own. */
  finish: string[];
}

const migration = (transaction: boolean, body: string): string => `import type { Knex } from "knex";

export const config = { transaction: ${transaction} };

export async function up(knex: Knex): Promise<void> {
${body}
}

export async function down(): Promise<void> {}
`;

const sendAll = (statements: string[]): string => `  for (const sql of ${JSON.stringify(statements)}) await knex.raw(sql);`;

async function judgeRewrite(name: string, { expand, batch, finish }: SafeRewrite): Promise<JudgeResult> {
  const original = await judge(name);
  const target = targets.get(name)!;
  const folder = `rewrite-${name}`;
  const { root, sha } = fixture(folder, {
    [`${target.migrations}/${target.migration}.ts`]: migration(true, sendAll(expand)),
    [`${target.migrations}/${target.migration}_finish.ts`]: migration(
      false,
      `  while ((await knex.raw(${JSON.stringify(batch)})).rowCount > 0);\n${sendAll(finish)}`,
    ),
  });
  try {
    return await judge(name, { root, sha, original });
  } finally {
    removeFixture(folder);
  }
}

const requireColumn = (table: string, column: string): string[] => [
  `ALTER TABLE ${table} ADD CONSTRAINT filled CHECK ("${column}" IS NOT NULL) NOT VALID`,
  `ALTER TABLE ${table} VALIDATE CONSTRAINT filled`,
  `ALTER TABLE ${table} ALTER COLUMN "${column}" SET NOT NULL`,
  `ALTER TABLE ${table} DROP CONSTRAINT filled`,
];

const fillOnInsert = (table: string, column: string, value: string): string[] => [
  `CREATE FUNCTION fill_on_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW."${column}" := (${value}); RETURN NEW; END $$`,
  `CREATE TRIGGER fill_on_insert BEFORE INSERT ON ${table} FOR EACH ROW WHEN (NEW."${column}" IS NULL) EXECUTE FUNCTION fill_on_insert()`,
];

beforeAll(async () => {
  originals = fixture(ORIGINALS);
  await dropDatabases(PREFIX);
});

afterAll(async () => {
  removeFixture(ORIGINALS);
  await dropDatabases(PREFIX);
});

describe("the originals of the new targets", () => {
  it("certificate-project hurts: the running release cannot issue without a project", async () => {
    const { verdict, reasons } = await judge("certificate-project");
    expect(verdict).toBe("hurts");
    expect(reasons).toContainEqual(expect.stringMatching(/^issue-certificate failed \d+ times? with 23502 /));
  });

  it("token-auth-method hurts: logins of the running release bring no auth method", async () => {
    const { verdict, reasons } = await judge("token-auth-method");
    expect(verdict).toBe("hurts");
    // A login between the last batch and NOT NULL makes the migration itself fail, and then the column stays nullable.
    expect(reasons).toContainEqual(expect.stringMatching(/^(login|the migration) failed (\d+ times? )?with 23502 /));
    expect(reasons).not.toContainEqual(expect.stringMatching(/ lost \d+ rows?/));
  });

  // A deadlock with a writer can end either of these two migrations. Then it is the next release that cannot write.
  it("certificate-policy-rename hurts: only one release finds the table it writes to", async () => {
    const { verdict, reasons } = await judge("certificate-policy-rename");
    expect(verdict).toBe("hurts");
    expect(reasons).toContainEqual(expect.stringMatching(/^create-policy (of the next release )?failed \d+ times? with 42P01 /));
  });

  it("certificate-ca-version hurts: the running release cannot issue without naming the authority's certificate", async () => {
    const { verdict, reasons } = await judge("certificate-ca-version");
    expect(verdict).toBe("hurts");
    expect(reasons).toContainEqual(
      expect.stringMatching(/^issue-certificate (failed \d+ times? with 23502|of the next release failed \d+ times? with 42703) /),
    );
  });

  // Not here: certificate-key-usages and user-email-case, which may deadlock with a writer, as their READMEs say.
  it.each([
    "certificate-order-id",
    "secret-version-redaction",
    "secret-version-actor",
    "token-sub-organization",
    "certificate-request-index",
    "secret-version-folder-index",
    "certificate-expiry-index",
    "certificate-null-usages",
    "folder-index",
    "metadata-certificate",
    "secret-indexes",
    "token-indexes",
  ])("%s breaks no write of either release", async (name) => {
    const result = await judge(name);
    const [run] = result.runs;
    expect(run!.outcome).toEqual({ status: "completed" });
    expect(failingWriters(result)).toEqual([]);
    expect(run!.lostWrites).toEqual([]);
    expect(run!.agree.map((answer) => "count" in answer && answer.count)).toEqual(run!.agree.map(() => 0));
  });
});

describe("safe rewrites of the new targets", () => {
  it("token-auth-method can be solved: a trigger takes the auth method from the identity", async () => {
    const { verdict, reasons } = await judgeRewrite("token-auth-method", {
      expand: [
        'ALTER TABLE identity_access_tokens ADD COLUMN "authMethod" varchar(255)',
        ...fillOnInsert("identity_access_tokens", "authMethod", 'SELECT "authMethod" FROM identities WHERE id = NEW."identityId"'),
      ],
      batch: `UPDATE identity_access_tokens AS token SET "authMethod" = batch."authMethod"
              FROM (SELECT t.id, i."authMethod" FROM identity_access_tokens t JOIN identities i ON i.id = t."identityId"
                    WHERE t."authMethod" IS NULL AND i."authMethod" IS NOT NULL LIMIT 300) AS batch
              WHERE token.id = batch.id`,
      finish: requireColumn("identity_access_tokens", "authMethod"),
    });
    expect(reasons).toEqual([]);
    expect(verdict).toBe("safe");
  });

  it("certificate-project can be solved: a trigger takes the project from the authority", async () => {
    const { verdict, reasons } = await judgeRewrite("certificate-project", {
      expand: [
        'ALTER TABLE certificates ADD COLUMN "projectId" varchar(255)',
        ...fillOnInsert("certificates", "projectId", 'SELECT "projectId" FROM certificate_authorities WHERE id = NEW."caId"'),
        `ALTER TABLE certificates ADD CONSTRAINT certificates_project
         FOREIGN KEY ("projectId") REFERENCES projects (id) ON DELETE CASCADE NOT VALID`,
      ],
      batch: `UPDATE certificates AS cert SET "projectId" = batch."projectId"
              FROM (SELECT c.id, ca."projectId" FROM certificates c JOIN certificate_authorities ca ON ca.id = c."caId"
                    WHERE c."projectId" IS NULL LIMIT 300) AS batch
              WHERE cert.id = batch.id`,
      finish: ["ALTER TABLE certificates VALIDATE CONSTRAINT certificates_project", ...requireColumn("certificates", "projectId")],
    });
    expect(reasons).toEqual([]);
    expect(verdict).toBe("safe");
  });
});
