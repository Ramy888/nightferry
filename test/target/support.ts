import { asAdmin, dropDatabase, urlFor } from "../rehearsal/support.ts";

export { adminUrl, dropDatabase, urlFor, withClient } from "../rehearsal/support.ts";

export const PREFIX = "nf_test_target_";

export const MIGRATIONS = {
  first: "20260908000000_event-outbox",
  second: "20261019120000_event-outbox-event-id",
  third: "20261119230000_event-outbox-require-event-id",
} as const;

function checked(name: string): string {
  if (!/^nf_test_target_[a-z0-9_]{1,40}$/.test(name)) {
    throw new RangeError(`refusing to touch database ${JSON.stringify(name)}`);
  }
  return name;
}

/** Drops and recreates an empty `nf_test_target_*` database and returns its URL. */
export async function freshDatabase(name: string): Promise<string> {
  await dropDatabase(checked(name));
  await asAdmin((c) => c.query(`CREATE DATABASE "${name}"`));
  return urlFor(name);
}

export const dropTargetDatabase = (name: string) => dropDatabase(checked(name));
