import type { Knex } from "knex";

import { defaultSleep, errorCode } from "../../src/rehearsal/db.ts";

const LOCK_NOT_AVAILABLE = "55P03";
const LONGEST_PAUSE_MS = 2_000;

export interface ShortLockOptions {
  lockTimeoutMs?: number;
  attempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Runs the statements in one short transaction. While a strong lock is waited for, every later write to the table queues
 * behind it, so each wait is short, and the pause between attempts lets the writes through.
 */
export async function withShortLock(knex: Knex, statements: string[], options: ShortLockOptions = {}): Promise<void> {
  const { lockTimeoutMs = 100, attempts = 30, sleep = defaultSleep } = options;
  for (let attempt = 1; ; attempt++) {
    try {
      await knex.transaction(async (trx) => {
        await trx.raw(`SET LOCAL lock_timeout = '${Math.trunc(lockTimeoutMs)}ms'`);
        for (const statement of statements) await trx.raw(statement);
      });
      return;
    } catch (error) {
      if (errorCode(error) !== LOCK_NOT_AVAILABLE || attempt >= attempts) throw error;
      await sleep(Math.min(100 * 2 ** (attempt - 1), LONGEST_PAUSE_MS));
    }
  }
}

/**
 * A URL for the database Knex is connected to: the backfill and the index builds need connections of their own, and Knex
 * keeps only the parts of the URL it was given. The parts go in the query, which also takes a socket's path as the host.
 */
export function connectionUrl(knex: Knex): string {
  const connection: unknown = knex.client.config.connection;
  if (typeof connection !== "object" || connection === null) {
    throw new TypeError("this migration needs Knex to be configured with a connection URL");
  }
  // Knex hides the password from enumeration.
  const parts = new Map<string, unknown>(
    Object.getOwnPropertyNames(connection).map((name) => [name, Reflect.get(connection, name)])
  );
  const database = parts.get("database");
  // TLS settings given as an object are not in the URL, and leaving them out would connect without TLS.
  const lostTls = typeof parts.get("ssl") === "object" && !parts.has("sslmode");
  if (typeof database !== "string" || lostTls) {
    throw new TypeError("this migration needs Knex to be configured with a connection URL");
  }
  const query = new URLSearchParams();
  for (const [name, value] of parts) {
    const plain = typeof value === "string" || typeof value === "number" || typeof value === "boolean";
    if (plain && name !== "database") query.set(name, String(value));
  }
  return `postgres:///${encodeURI(database)}?${query}`;
}
