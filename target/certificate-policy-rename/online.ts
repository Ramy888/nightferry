import type { Knex } from "knex";
import { runBackfill } from "../../src/backfill/backfill.ts";
import { defaultSleep, errorCode } from "../../src/rehearsal/db.ts";

const LOCK_TIMEOUT_MS = 100;
const ATTEMPTS = 100;
const RETRY_MS = 100;
const RETRYABLE = ["55P03", "40P01"];

/**
 * Runs `work` in one transaction that gives up its place in the queue when a lock is not free soon, because every write that
 * comes later waits behind it. Then it tries again.
 */
export async function withShortLocks(
  knex: Knex,
  work: (trx: Knex.Transaction) => Promise<unknown>,
  attempts = ATTEMPTS,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await knex.transaction(async (trx) => {
        await trx.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
        await work(trx);
      });
      return;
    } catch (error) {
      if (attempt >= attempts || !RETRYABLE.includes(errorCode(error) ?? "")) throw error;
      await defaultSleep(RETRY_MS);
    }
  }
}

export interface Constraint {
  table: string;
  name: string;
  definition: string;
}

/** Adds the constraint unless an earlier run did, and checks the rows already there without holding up writes. */
export async function addConstraint(knex: Knex, { table, name, definition }: Constraint): Promise<void> {
  await withShortLocks(knex, async (trx) => {
    const { rowCount } = await trx.raw("SELECT 1 FROM pg_constraint WHERE conrelid = ?::regclass AND conname = ?", [`"${table}"`, name]);
    if (rowCount === 0) await trx.raw(`ALTER TABLE "${table}" ADD CONSTRAINT "${name}" ${definition} NOT VALID`);
  });
  await withShortLocks(knex, (trx) => trx.raw(`ALTER TABLE "${table}" VALIDATE CONSTRAINT "${name}"`));
}

/** The address Knex connects to, which it keeps only in parts. Every part but the database may stand in the query. */
export function urlOf(knex: Knex): string {
  const settings = knex.client.connectionSettings as Record<string, unknown>;
  const url = new URL("postgres:///");
  url.pathname = `/${encodeURIComponent(String(settings.database))}`;
  // Knex hides the password from enumeration.
  for (const [name, value] of Object.entries({ ...settings, password: settings.password })) {
    if (name !== "database" && typeof value === "string" && value !== "") url.searchParams.set(name, value);
  }
  return url.toString();
}

export interface ListedFill {
  /** Table that numbers the rows to fill, because `runBackfill` goes by a whole number and these rows have a uuid. */
  list: string;
  /** Query for the ids of those rows. */
  ids: string;
  /** SQL function that fills the row with the given id and returns true. */
  fill: string;
}

export const backfillId = (list: string): string => `certificate-policy-rename:${list}`;

/** Makes the next run of these backfills start from the first number; what is done stays marked in the list. */
export async function forgetBackfills(knex: Knex, lists: string[]): Promise<void> {
  if (await knex.schema.hasTable("nightferry_backfill")) {
    await knex("nightferry_backfill").whereIn("id", lists.map(backfillId)).delete();
  }
}

/** Fills the rows that `ids` finds now, and those an interrupted run still had to do. */
export async function fillListed(knex: Knex, { list, ids, fill }: ListedFill): Promise<void> {
  await withShortLocks(knex, async (trx) => {
    await trx.raw(`CREATE TABLE IF NOT EXISTS "${list}" (n bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, id uuid NOT NULL, done boolean NOT NULL DEFAULT false)`);
    const { rowCount } = await trx.raw(`
      INSERT INTO "${list}" (id) SELECT id FROM (${ids}) AS wanted
      WHERE NOT EXISTS (SELECT 1 FROM "${list}" AS listed WHERE listed.id = wanted.id AND NOT listed.done)`);
    // A backfill stops at the highest number there was when it began, so it would never reach the new ones.
    if (rowCount > 0) await forgetBackfills(trx, [list]);
  });
  await runBackfill({
    url: urlOf(knex),
    plan: { id: backfillId(list), table: list, key: "n", set: `done = ${fill}(id)`, where: "NOT done", batchSize: 500 },
    pauseMs: 10,
    // Under Postgres' deadlock_timeout of a second, so that in a deadlock the backfill gives way and not the app.
    lockTimeoutMs: 500,
    retries: 8,
  });
}
