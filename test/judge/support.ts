import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { targets } from "../../target/targets.ts";
import { FIXTURE_GIT_ENV } from "../git-env.ts";
import { asAdmin, dropDatabase } from "../rehearsal/support.ts";

export { adminUrl, urlFor, withClient } from "../rehearsal/support.ts";

export const REPOSITORY = fileURLToPath(new URL("../../", import.meta.url));
export const FIXTURES = join(REPOSITORY, ".nightferry/test-judge");

export const CERTIFICATES = "target/certificates/migrations";
export const UPSTREAM = `${CERTIFICATES}/20251021112356_add-certificate-auto-renewal.ts`;
const SECOND = `${CERTIFICATES}/20251021112357_finish-certificate-auto-renewal.ts`;

export interface Fixture {
  root: string;
  sha: string;
  write: (files: Record<string, string>) => void;
  /** Commits everything in the fixture and returns the new sha. */
  commit: () => string;
  git: (...args: string[]) => string;
}

const ORIGINALS = fileURLToPath(new URL("originals/", import.meta.url));

/** Puts every migration under judgement back as upstream wrote it, whatever the night crew has made of it in `target/`. */
function restoreOriginals(root: string): void {
  for (const { name, migrations, before } of targets.values()) {
    const folder = join(root, migrations);
    for (const file of readdirSync(folder)) {
      if (file > `${before}.ts`) rmSync(join(folder, file), { recursive: true });
    }
    for (const file of readdirSync(join(ORIGINALS, name))) {
      const text = readFileSync(join(ORIGINALS, name, file), "utf8");
      const atHome = text.replaceAll(`"../../../../target/${name}/`, '"../').replaceAll('"../../../../target/', '"../../');
      writeFileSync(join(folder, file), atHome);
    }
  }
}

/**
 * A git repository inside this one, so `node_modules` resolves, holding `target/` and `src/` with the original migrations
 * and `files` written over them.
 */
export function fixture(name: string, files: Record<string, string> = {}): Fixture {
  const root = join(FIXTURES, name);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const folder of ["target", "src"]) cpSync(join(REPOSITORY, folder), join(root, folder), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      env: { ...process.env, ...FIXTURE_GIT_ENV },
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  const write = (changed: Record<string, string>) => {
    for (const [file, text] of Object.entries(changed)) writeFileSync(join(root, file), text);
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "-q", "--no-gpg-sign", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  restoreOriginals(root);
  write(files);
  git("init", "-q");
  return { root, sha: commit(), write, commit, git };
}

export const removeFixture = (name: string): void => rmSync(join(FIXTURES, name), { recursive: true, force: true });

/** Names of the databases that start with `prefix`. */
export async function databasesNamed(prefix: string): Promise<string[]> {
  const { rows } = await asAdmin((c) =>
    c.query<{ datname: string }>("SELECT datname FROM pg_database WHERE starts_with(datname, $1)", [prefix]),
  );
  return rows.map(({ datname }) => datname);
}

export async function dropDatabases(prefix: string): Promise<void> {
  if (!prefix.startsWith("nf_test_judge_")) throw new RangeError(`refusing to drop databases named ${prefix}*`);
  await Promise.all((await databasesNamed(prefix)).map(dropDatabase));
}

/** A migration file that runs `statements`, importing the schema as upstream's do. */
export const migrationFile = (statements: string[], transaction = true): string => `import type { Knex } from "knex";
import { TableName } from "../src/schema.ts";

export const config = { transaction: ${transaction} };

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.Certificate))) throw new Error("no certificates table");
  for (const sql of ${JSON.stringify(statements, null, 2)}) await knex.raw(sql);
}

export async function down(): Promise<void> {}
`;

const CONFIGS = "pki_api_enrollment_configs";

export const syncTrigger = (body: string): string[] => [
  `CREATE FUNCTION sync_renewal_days() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NEW; END $$`,
  `CREATE TRIGGER sync_renewal_days BEFORE INSERT OR UPDATE ON ${CONFIGS} FOR EACH ROW EXECUTE FUNCTION sync_renewal_days()`,
];

const STEPS = {
  columns: [
    `ALTER TABLE ${CONFIGS} ADD COLUMN "renewBeforeDays" integer`,
    `ALTER TABLE certificates ADD COLUMN "renewBeforeDays" integer, ADD COLUMN "renewedFromCertificateId" uuid,
     ADD COLUMN "renewedByCertificateId" uuid, ADD COLUMN "renewalError" text,
     ADD COLUMN "keyAlgorithm" varchar(255), ADD COLUMN "signatureAlgorithm" varchar(255)`,
  ],
  sync: syncTrigger(`
    IF TG_OP = 'INSERT' THEN
      NEW."renewBeforeDays" := COALESCE(NEW."renewBeforeDays", NEW."autoRenewDays");
      NEW."autoRenewDays" := NEW."renewBeforeDays";
    ELSIF NEW."renewBeforeDays" IS DISTINCT FROM OLD."renewBeforeDays" THEN
      NEW."autoRenewDays" := NEW."renewBeforeDays";
    ELSE
      NEW."renewBeforeDays" := NEW."autoRenewDays";
    END IF;`),
  foreignKeys: ["renewedFromCertificateId", "renewedByCertificateId"].map(
    (column) =>
      `ALTER TABLE certificates ADD CONSTRAINT "fk_${column}" FOREIGN KEY ("${column}") REFERENCES certificates (id) ON DELETE SET NULL NOT VALID`,
  ),
  copy: [`UPDATE ${CONFIGS} SET "renewBeforeDays" = "autoRenewDays" WHERE "renewBeforeDays" IS DISTINCT FROM "autoRenewDays"`],
  validate: ["renewedFromCertificateId", "renewedByCertificateId"].map((column) => `ALTER TABLE certificates VALIDATE CONSTRAINT "fk_${column}"`),
  indexes: ["renewedFromCertificateId", "renewedByCertificateId", "renewBeforeDays"].map(
    (column) => `CREATE INDEX CONCURRENTLY "idx_${column}" ON certificates ("${column}")`,
  ),
  last: [] as string[],
};

export type Steps = typeof STEPS;

/** The safe rewrite of the certificates migration, split over two files, with some of its steps replaced. */
export function rewrite(change: (steps: Steps) => Partial<Steps> = () => ({})): Record<string, string> {
  const { columns, sync, foreignKeys, copy, validate, indexes, last } = { ...STEPS, ...change(STEPS) };
  return {
    [UPSTREAM]: migrationFile([...columns, ...sync, ...foreignKeys]),
    [SECOND]: migrationFile([...copy, ...validate, ...indexes, ...last], false),
  };
}
