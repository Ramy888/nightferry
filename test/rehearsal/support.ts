import { Client } from "pg";
import { databaseUrl } from "../../src/rehearsal/db.ts";

export function adminUrl(): string {
  const url = process.env.NIGHTFERRY_TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      "NIGHTFERRY_TEST_DATABASE_URL is not set. Point it at a running Postgres, " +
        "for example postgres://postgres@127.0.0.1:55433/postgres",
    );
  }
  return url;
}

export const urlFor = (database: string) => databaseUrl(adminUrl(), database);

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function waitUntil(
  what: string,
  check: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** Waits until a session has been waiting for a table lock for at least `ms`. */
export const waitUntilBlocked = (url: string, ms: number) =>
  withClient(url, (c) =>
    waitUntil(`a session blocked for ${ms} ms`, async () => {
      const { rowCount } = await c.query(
        `SELECT 1 FROM pg_locks
         WHERE locktype = 'relation' AND NOT granted
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND clock_timestamp() - waitstart >= $1 * interval '1 ms'`,
        [ms],
      );
      return rowCount! > 0;
    }),
  );

/** A sleep for `watchLocks`, which sleeps `everyMs` after each look at the locks. */
export function countLooks(everyMs: number) {
  let looks = 0;
  return {
    sleep: async (ms: number) => {
      if (ms === everyMs) looks++;
      await sleep(ms);
    },
    /** Resolves once a look that began after this call is over. */
    next: () => {
      const seen = looks;
      return waitUntil("a look at the locks", () => looks >= seen + 2);
    },
  };
}

export async function withClient<T>(
  url: string,
  use: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await use(client);
  } finally {
    await client.end();
  }
}

export const asAdmin = <T>(use: (client: Client) => Promise<T>) =>
  withClient(adminUrl(), use);

export const dropDatabase = (name: string) =>
  asAdmin((c) => c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));

export async function databaseExists(name: string): Promise<boolean> {
  const result = await asAdmin((c) =>
    c.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]),
  );
  return result.rowCount === 1;
}

/** A template database holding `nf_items` with `rows` rows. */
export async function createTemplate(name: string, rows = 20_000) {
  await dropDatabase(name);
  await asAdmin((c) => c.query(`CREATE DATABASE "${name}"`));
  await withClient(urlFor(name), async (c) => {
    await c.query(
      `CREATE TABLE nf_items (
         id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
         qty int NOT NULL DEFAULT 0,
         note text
       )`,
    );
    await c.query(
      `INSERT INTO nf_items (qty, note)
       SELECT g % 100, 'seed' FROM generate_series(1, ${Math.trunc(rows)}) g`,
    );
  });
}

/** Holds table locks on `nf_items` in an open transaction until released. */
export async function holdLock(url: string, ...modes: string[]) {
  const client = new Client({ connectionString: url });
  await client.connect();
  await client.query("BEGIN");
  for (const mode of modes) {
    await client.query(`LOCK TABLE nf_items IN ${mode} MODE`);
  }
  return {
    release: async () => {
      await client.query("COMMIT");
      await client.end();
    },
  };
}
