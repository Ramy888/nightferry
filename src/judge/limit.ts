import { close, connect, messageOf } from "../rehearsal/db.ts";

/** The `application_name` of the migration's sessions, which tells them from the writers' and the watcher's. */
export const MIGRATION_SESSION = "nightferry-migration";

const POLL_MS = 10;

const END_SESSIONS = `
SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE datname = current_database() AND application_name = $1`;

export function migrationUrl(url: string): string {
  const named = new URL(url);
  named.searchParams.set("application_name", MIGRATION_SESSION);
  return named.toString();
}

/** Whether `work` is still going after `limitMs`. How it ends is for the caller to await. */
export async function outlasts(work: Promise<unknown>, limitMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<boolean>((resolve) => {
    timer = setTimeout(resolve, limitMs, true);
  });
  const settled = work.then(
    () => false,
    () => false,
  );
  try {
    return await Promise.race([settled, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ends the migration's sessions in the database of `url` until `migration` has settled and none is left.
 * Once is not enough: the pool opens a new connection when one dies between two queries.
 */
export async function endMigration(url: string, migration: Promise<unknown>, sleep: (ms: number) => Promise<void>): Promise<void> {
  let settled = false;
  const settle = () => {
    settled = true;
  };
  migration.then(settle, settle);
  try {
    const client = await connect(url);
    try {
      for (;;) {
        // Read before the query, so that the last look at the sessions began after the migration was over.
        const over = settled;
        const { rowCount } = await client.query(END_SESSIONS, [MIGRATION_SESSION]);
        if (over && rowCount === 0) return;
        await sleep(POLL_MS);
      }
    } finally {
      await close(client);
    }
  } catch (error) {
    // Without the code of the cause, which would be taken for the migration's own failure.
    throw new Error(`the migration was over its limit and could not be stopped: ${messageOf(error)}`, { cause: error });
  }
}
