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
