import type { Knex } from "knex";

import { defaultSleep, errorCode } from "../../src/rehearsal/db.ts";
import { TableName } from "./src/schema.ts";

// Writes queue behind a strong lock that is itself waiting, so this bounds how long a migration can hold them up.
const LOCK_TIMEOUT = "100ms";
const ATTEMPTS = 150;
const PAUSE_MS = 500;
const LOCK_NOT_AVAILABLE = "55P03";
const DEADLOCK_DETECTED = "40P01";

const BATCH = 1000;

export interface BrieflyOptions {
  attempts?: number;
  pauseMs?: number;
}

/** Runs `work` in a transaction of its own that gives up its place in a lock queue soon, and tries again after a pause. */
export async function briefly<T>(
  knex: Knex,
  work: (trx: Knex.Transaction) => Promise<T>,
  { attempts = ATTEMPTS, pauseMs = PAUSE_MS }: BrieflyOptions = {}
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await knex.transaction(async (trx) => {
        await trx.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
        return work(trx);
      });
    } catch (error) {
      const code = errorCode(error);
      const retryable = code === LOCK_NOT_AVAILABLE || code === DEADLOCK_DETECTED;
      if (!retryable || attempt >= attempts) throw error;
      await defaultSleep(pauseMs);
    }
  }
}

/**
 * Keeps `autoRenewDays` and `renewBeforeDays` equal, whichever of them a release writes. The trigger's name sorts after
 * `pki_api_enrollment_configs_updatedAt`, so it runs last and can keep `updatedAt` as it was while rows are only copied.
 */
export async function syncRenewalDays(trx: Knex.Transaction): Promise<void> {
  await trx.raw(`
    CREATE OR REPLACE FUNCTION sync_pki_api_enrollment_config_renew_days() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        NEW."renewBeforeDays" := COALESCE(NEW."renewBeforeDays", NEW."autoRenewDays");
        NEW."autoRenewDays" := NEW."renewBeforeDays";
        RETURN NEW;
      END IF;
      IF NEW."renewBeforeDays" IS DISTINCT FROM OLD."renewBeforeDays" THEN
        NEW."autoRenewDays" := NEW."renewBeforeDays";
      ELSIF NEW."autoRenewDays" IS DISTINCT FROM OLD."autoRenewDays" THEN
        NEW."renewBeforeDays" := NEW."autoRenewDays";
      END IF;
      IF current_setting('certificates.copying_renewal_days', true) = 'on' THEN
        NEW."updatedAt" := OLD."updatedAt";
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await trx.raw(`
    CREATE OR REPLACE TRIGGER sync_pki_api_enrollment_config_renew_days
    BEFORE INSERT OR UPDATE ON "${TableName.PkiApiEnrollmentConfig}"
    FOR EACH ROW EXECUTE FUNCTION sync_pki_api_enrollment_config_renew_days()
  `);
}

/** Makes the sync trigger keep `updatedAt` for the rest of the transaction, because copying days is no edit by a user. */
export async function keepUpdatedAt(trx: Knex.Transaction): Promise<void> {
  await trx.raw("SET LOCAL certificates.copying_renewal_days = 'on'");
}

/**
 * Copies `autoRenewDays` into `renewBeforeDays` in small transactions, until no row differs. `runBackfill` cannot do this: it walks an
 * integer key, and this table has only a uuid. Running it again goes on with the rows that still differ.
 */
export async function copyRenewalDays(knex: Knex): Promise<void> {
  const table = TableName.PkiApiEnrollmentConfig;
  const copyBatch = async (trx: Knex.Transaction): Promise<number> => {
    const { rows } = await trx.raw<{ rows: { id: string }[] }>(
      `SELECT "id" FROM "${table}" WHERE "autoRenewDays" IS DISTINCT FROM "renewBeforeDays" ORDER BY "id" LIMIT ${BATCH}`
    );
    await keepUpdatedAt(trx);
    await trx.raw(
      `UPDATE "${table}" SET "renewBeforeDays" = "autoRenewDays"
       WHERE "id" = ANY (?::uuid[]) AND "autoRenewDays" IS DISTINCT FROM "renewBeforeDays"`,
      [rows.map(({ id }) => id)]
    );
    return rows.length;
  };
  let differing: number;
  do {
    differing = await briefly(knex, copyBatch);
  } while (differing > 0);
}
