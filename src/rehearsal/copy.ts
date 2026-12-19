import { close, connect, databaseUrl } from "./db.ts";

export interface CopyOptions {
  adminUrl: string;
  template: string;
  name: string;
}

// Strict on purpose: the program picks these names, and Postgres silently
// truncates names over 63 bytes, so "nf_" plus 60 characters stays well inside.
const COPY_NAME = /^nf_[a-z0-9_]{1,60}$/;

export function quoteIdent(identifier: string): string {
  if (identifier.includes("\0")) {
    throw new RangeError("identifiers cannot contain a NUL character");
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Runs `use` against a fresh copy of `template` and always drops the copy.
 * If `use` fails and the drop fails too, the error from `use` is the one thrown.
 */
export async function withCopy<T>(
  { adminUrl, template, name }: CopyOptions,
  use: (url: string) => Promise<T>,
): Promise<T> {
  if (!COPY_NAME.test(name)) {
    throw new RangeError(
      `refusing to manage database ${JSON.stringify(name)}: copy names must match ${COPY_NAME}`,
    );
  }
  const admin = await connect(adminUrl);
  try {
    await dropCopy(admin, name);
    await admin.query(
      `CREATE DATABASE ${quoteIdent(name)} TEMPLATE ${quoteIdent(template)} STRATEGY FILE_COPY`,
    );
    let outcome: Outcome<T>;
    try {
      outcome = { ok: true, value: await use(databaseUrl(adminUrl, name)) };
    } catch (error) {
      outcome = { ok: false, error };
    }
    try {
      await dropCopy(admin, name);
    } catch (dropError) {
      // When `use` already failed, that failure is the one worth reporting.
      if (outcome.ok) throw dropError;
    }
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  } finally {
    await close(admin);
  }
}

function dropCopy(admin: { query: (sql: string) => Promise<unknown> }, name: string) {
  return admin.query(
    `DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`,
  );
}
