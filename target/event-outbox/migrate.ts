import { fileURLToPath } from "node:url";

import { knex } from "knex";

const directory = fileURLToPath(new URL("./migrations", import.meta.url));

const withoutExtension = (file: string) => file.replace(/\.ts$/, "");

// Knex names a recorded migration `name` and one still to run `file`.
const fileOf = (migration: { name?: string; file?: string }): string =>
  withoutExtension(migration.name ?? migration.file ?? "");

/**
 * Runs the migrations in order up to and including `name`, or all of them for "latest".
 * Knex runs each one in a transaction unless it exports `config = { transaction: false }`,
 * records it in its own migrations table and skips the ones already recorded.
 */
export async function migrateTo(url: string, name: string | "latest"): Promise<void> {
  const db = knex({ client: "pg", connection: url });
  try {
    if (name === "latest") {
      await db.migrate.latest({ directory });
      return;
    }
    const target = withoutExtension(name);
    const [completed, pending] = await db.migrate.list({ directory });
    const known = [...completed, ...pending].map(fileOf);
    if (!known.includes(target)) {
      throw new RangeError(`no migration named ${JSON.stringify(name)}`);
    }
    for (const migration of pending) {
      // eslint-disable-next-line no-await-in-loop -- migrations run one after another, in order
      await db.migrate.up({ directory });
      if (fileOf(migration) === target) break;
    }
  } finally {
    await db.destroy();
  }
}
