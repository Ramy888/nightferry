import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { migrateTo } from "../../target/migrate.ts";
import { quoteIdent, withCopy } from "../rehearsal/copy.ts";
import { close, connect, errorCode, messageOf } from "../rehearsal/db.ts";
import type { Target } from "./target.ts";

/** This program's own checkout, the only source of what judges a migration. */
export const OWN_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** How long one statement of the migrations or the seed may take. */
const STATEMENT_LIMIT_MS = 10 * 60_000;
const QUERY_CANCELED = "57014";

const LOCAL_IMPORT = /from "(\.[^"]+)"/g;

const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b);

export const databaseName = (prefix: string, kind: string, target: Target, ...rest: (string | number)[]): string =>
  `${prefix}${[kind, target.name.replaceAll("-", "_"), ...rest].join("_")}`;

/** The target's migration files up to and including `before`, by name. */
function migrationsBefore(root: string, target: Target): string[] {
  const last = `${target.before}.ts`;
  const files = readdirSync(join(root, target.migrations)).filter((file) => file <= last);
  return files.sort(byCodeUnit);
}

/** The files and every local file they import, however indirectly. */
function withImports(files: string[]): string[] {
  const found = new Set(files);
  for (const file of found) {
    for (const [, imported = ""] of readFileSync(file, "utf8").matchAll(LOCAL_IMPORT)) {
      found.add(resolve(dirname(file), imported));
    }
  }
  return [...found].sort(byCodeUnit);
}

/** Names the template after everything that decides what is in it, so a changed seed gets a new one. */
export function templateName(target: Target, rows: number, prefix = "nf_", root = OWN_ROOT): string {
  const folder = join(root, target.migrations);
  const files = [...migrationsBefore(root, target).map((file) => join(folder, file)), join(dirname(folder), "seed.ts")];
  const hash = createHash("sha256");
  for (const file of withImports(files)) hash.update(JSON.stringify([relative(root, file), readFileSync(file, "utf8")]));
  return databaseName(prefix, "tpl", target, rows, hash.digest("hex").slice(0, 8));
}

/** Throws unless the judged root starts from the same migrations as this program: the template would not fit it. */
export function requireSameStart(root: string, target: Target): void {
  const own = migrationsBefore(OWN_ROOT, target);
  const judged = migrationsBefore(root, target);
  const differing = [...new Set([...own, ...judged])].find((file) => {
    if (!own.includes(file) || !judged.includes(file)) return true;
    const read = (from: string) => readFileSync(join(from, target.migrations, file));
    return !read(OWN_ROOT).equals(read(root));
  });
  if (differing !== undefined) {
    throw new Error(`${join(target.migrations, differing)} differs from the judge's own, so this root cannot be judged against its template`);
  }
}

/** Returns the name of a seeded database at `before`, building it first when there is none. */
export async function ensureTemplate(
  adminUrl: string,
  root: string,
  target: Target,
  rows: number,
  prefix = "nf_",
  limitMs = STATEMENT_LIMIT_MS,
): Promise<string> {
  requireSameStart(root, target);
  const name = templateName(target, rows, prefix);
  const admin = await connect(adminUrl);
  try {
    // Two judges that both find no template would drop each other's half-built one.
    await admin.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [name]);
    const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (rowCount === 1) return name;
    const unfinished = name.replace(`${prefix}tpl_`, `${prefix}tmp_`);
    await withCopy({ adminUrl, template: "template0", name: unfinished }, async (url) => {
      const database = quoteIdent(unfinished);
      // Set on the database, so that it holds in every session, whichever way a seed connects.
      await admin.query(`ALTER DATABASE ${database} SET statement_timeout = ${limitMs}`);
      try {
        await migrateTo(url, join(OWN_ROOT, target.migrations), target.before);
        await target.seed(url, rows);
      } catch (error) {
        if (errorCode(error) !== QUERY_CANCELED) throw error;
        throw new Error(
          `the template of ${target.name} with ${rows} rows was not built, with a limit of ${limitMs} ms per statement: ${messageOf(error)}`,
          { cause: error },
        );
      }
      await admin.query(`ALTER DATABASE ${database} RESET statement_timeout`);
      await admin.query(`ALTER DATABASE ${database} RENAME TO ${quoteIdent(name)}`);
    });
    return name;
  } finally {
    await close(admin);
  }
}
