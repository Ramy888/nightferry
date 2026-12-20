import type { Knex } from "knex";
import { defaultSleep, errorCode } from "../../src/rehearsal/db.ts";
import { TableName } from "../tables.ts";

const LOCK_NOT_AVAILABLE = "55P03";
const PATIENT = "SET LOCAL lock_timeout = '5s'";

export interface RetryOptions {
  attempts?: number;
  pauseMs?: number;
}

/** Runs the statements in one transaction, and all of them again when a lock did not come in time. */
export async function runLocked(knex: Knex, statements: string[], { attempts = 60, pauseMs = 250 }: RetryOptions = {}): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await knex.transaction(async (trx) => {
        for (const sql of [PATIENT, ...statements]) await trx.raw(sql);
      });
      return;
    } catch (error) {
      if (errorCode(error) !== LOCK_NOT_AVAILABLE || attempt >= attempts) throw error;
      await defaultSleep(pauseMs);
    }
  }
}

/**
 * Writes queue behind a session that waits for ACCESS EXCLUSIVE, so that wait is short. Postgres cancels an autovacuum only
 * after it was waited for a second, which the weaker lock does first without holding up any write.
 * The commit does not wait for the disk with the lock in hand. Knex records the migration in a later commit, which does wait,
 * and the log reaches the disk in order, so a crash cannot keep the record and lose the change.
 */
export const alterCertificates = (knex: Knex, statements: string[], retry?: RetryOptions): Promise<void> =>
  runLocked(
    knex,
    [
      `LOCK TABLE "${TableName.Certificate}" IN SHARE UPDATE EXCLUSIVE MODE`,
      "SET LOCAL lock_timeout = '100ms'",
      "SET LOCAL synchronous_commit = off",
      `LOCK TABLE "${TableName.Certificate}" IN ACCESS EXCLUSIVE MODE`,
      ...statements,
    ],
    retry,
  );

export const DROP_KEEP_IN_STEP = [
  `DROP TRIGGER IF EXISTS certs_orderid_keep_in_step ON "${TableName.Certificate}"`,
  "DROP FUNCTION IF EXISTS certs_orderid_keep_in_step()",
];

/** The running release renews without knowing about orders, so the first renewal of a certificate joins its order here. */
export const KEEP_IN_STEP = [
  ...DROP_KEEP_IN_STEP,
  `CREATE FUNCTION certs_orderid_keep_in_step() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     IF TG_OP = 'UPDATE' AND (
       NEW."renewedFromCertificateId" IS NOT DISTINCT FROM OLD."renewedFromCertificateId"
       OR NEW."orderId" IS DISTINCT FROM OLD."orderId"
     ) THEN
       RETURN NEW;
     END IF;
     IF NOT EXISTS (
       SELECT 1 FROM "${TableName.Certificate}"
       WHERE "renewedFromCertificateId" = NEW."renewedFromCertificateId" AND id <> NEW.id
     ) THEN
       NEW."orderId" := COALESCE(
         (SELECT "orderId" FROM "${TableName.Certificate}" WHERE id = NEW."renewedFromCertificateId"),
         NEW."orderId"
       );
     END IF;
     RETURN NEW;
   END $$`,
  `CREATE TRIGGER certs_orderid_keep_in_step
   BEFORE INSERT OR UPDATE OF "renewedFromCertificateId" ON "${TableName.Certificate}"
   FOR EACH ROW WHEN (NEW."renewedFromCertificateId" IS NOT NULL)
   EXECUTE FUNCTION certs_orderid_keep_in_step()`,
];

/** The URL of a connection that Knex has parsed into its parts, for `runBackfill`, which connects by itself. */
export function urlOf(connection: Record<string, unknown>): string {
  const { database, password, ssl, sslmode, ...rest } = connection;
  if (typeof database !== "string") throw new TypeError("the backfill needs a Knex connection that names its database");
  if (typeof ssl === "object" && ssl !== null && sslmode === undefined) {
    throw new TypeError("the backfill needs the SSL settings of the Knex connection as parameters of a URL");
  }
  const url = new URL(`postgres://localhost/${encodeURIComponent(database)}`);
  const parts = { ...rest, password, sslmode, ssl: typeof ssl === "boolean" ? Number(ssl) : undefined };
  for (const [name, value] of Object.entries(parts)) {
    if (typeof value === "string" || typeof value === "number") url.searchParams.set(name, String(value));
  }
  return url.toString();
}

/** One queue of orders to hand out for each pass of the backfill. */
export const QUEUES = ["certificate_order_backfill_1", "certificate_order_backfill_2"];

export const DROP_QUEUES = [
  ...QUEUES.map((queue) => `DROP TABLE IF EXISTS "${queue}"`),
  "DROP FUNCTION IF EXISTS apply_certificate_orders()",
];
