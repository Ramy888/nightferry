import { knex } from "knex";
import { asAdmin, dropDatabase, urlFor } from "../rehearsal/support.ts";

export { adminUrl, dropDatabase, urlFor, withClient } from "../rehearsal/support.ts";

export const PREFIX = "nf_test_target_";

export const MIGRATIONS = {
  first: "20260908000000_event-outbox",
  second: "20261019120000_event-outbox-event-id",
  third: "20261119230000_event-outbox-require-event-id",
} as const;

/** Orders strings by code unit, the same everywhere, unlike a locale comparison. */
export const byCode = (a: string, b: string): number => Number(a > b) - Number(a < b);

export const CERT_MIGRATIONS = {
  base: "20251020000000_base",
  autoRenewal: "20251021112356_add-certificate-auto-renewal",
} as const;

function checked(name: string): string {
  if (!/^nf_test_(target|cert)_[a-z0-9_]{1,40}$/.test(name)) {
    throw new RangeError(`refusing to touch database ${JSON.stringify(name)}`);
  }
  return name;
}

/** Drops and recreates an empty `nf_test_target_*` or `nf_test_cert_*` database and returns its URL. */
export async function freshDatabase(name: string): Promise<string> {
  await dropDatabase(checked(name));
  await asAdmin((c) => c.query(`CREATE DATABASE "${name}"`));
  return urlFor(name);
}

export const dropTargetDatabase = (name: string) => dropDatabase(checked(name));

/** Undoes the recorded migrations that come after `name`, the last one first; without a name, all of them. */
export async function rollBackTo(url: string, directory: string, name?: string): Promise<void> {
  const db = knex({ client: "pg", connection: url });
  try {
    const recorded = await db<{ name: string }>("knex_migrations").select("name");
    const later = recorded.filter((migration) => name === undefined || migration.name > `${name}.ts`);
    for (const _ of later) await db.migrate.down({ directory });
  } finally {
    await db.destroy();
  }
}
