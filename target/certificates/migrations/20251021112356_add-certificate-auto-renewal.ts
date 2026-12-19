import type { Knex } from "knex";
import type { Client } from "pg";

import { runBackfill } from "../../../src/backfill/backfill.ts";
import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { close, connect, defaultSleep, errorCode } from "../../../src/rehearsal/db.ts";
import { TableName } from "../src/schema.ts";

export const config = { transaction: false };

const BACKFILL_ID = "certificates:renew-before-days";
const BACKFILL_VIEW = "pki_api_enrollment_configs_backfill";

// Writes queue behind a statement that waits for a strong lock, so it gives up quickly and tries again later.
const LOCK_TIMEOUT_MS = 100;
const LOCK_ATTEMPTS = 50;
const LOCK_RETRY_MS = 200;
const LOCK_NOT_AVAILABLE = "55P03";

const INDEX_WAIT_MS = 60 * 60 * 1000;

const ADD_CONFIG_COLUMN = `ALTER TABLE "${TableName.PkiApiEnrollmentConfig}" ADD COLUMN IF NOT EXISTS "renewBeforeDays" integer`;

const ADD_CERTIFICATE_COLUMNS = `
  ALTER TABLE "${TableName.Certificate}"
    ADD COLUMN IF NOT EXISTS "renewBeforeDays" integer,
    ADD COLUMN IF NOT EXISTS "renewedFromCertificateId" uuid,
    ADD COLUMN IF NOT EXISTS "renewedByCertificateId" uuid,
    ADD COLUMN IF NOT EXISTS "renewalError" text,
    ADD COLUMN IF NOT EXISTS "keyAlgorithm" varchar(255),
    ADD COLUMN IF NOT EXISTS "signatureAlgorithm" varchar(255)`;

// Whichever column a release writes wins. The inner IF recognises the backfill, which only fills in the missing copy:
// that is no change to the config, so it must not look like one in "updatedAt".
const CREATE_SYNC_FUNCTION = `
  CREATE OR REPLACE FUNCTION sync_renew_before_days() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      NEW."renewBeforeDays" := COALESCE(NEW."renewBeforeDays", NEW."autoRenewDays");
      NEW."autoRenewDays" := NEW."renewBeforeDays";
    ELSIF NEW."renewBeforeDays" IS DISTINCT FROM OLD."renewBeforeDays" THEN
      IF OLD."renewBeforeDays" IS NULL
        AND NEW."renewBeforeDays" = OLD."autoRenewDays"
        AND NEW."autoRenew" IS NOT DISTINCT FROM OLD."autoRenew" THEN
        NEW."updatedAt" := OLD."updatedAt";
      END IF;
      NEW."autoRenewDays" := NEW."renewBeforeDays";
    ELSE
      NEW."renewBeforeDays" := NEW."autoRenewDays";
    END IF;
    RETURN NEW;
  END $$`;

// Triggers fire in the order of their names, so this one runs after "pki_api_enrollment_configs_updatedAt".
const CREATE_SYNC_TRIGGER = `
  CREATE OR REPLACE TRIGGER "sync_renew_before_days"
  BEFORE INSERT OR UPDATE ON "${TableName.PkiApiEnrollmentConfig}"
  FOR EACH ROW EXECUTE FUNCTION sync_renew_before_days()`;

// The backfill walks a bigint and these rows have a uuid, so the view offers half of the uuid as a number. Rows that
// share a number are still all filled: a batch takes every row up to its last number.
const CREATE_BACKFILL_VIEW = `
  CREATE OR REPLACE VIEW "${BACKFILL_VIEW}" AS
  SELECT ('x' || right(replace("id"::text, '-', ''), 16))::bit(64)::bigint AS "key", "autoRenewDays", "renewBeforeDays"
  FROM "${TableName.PkiApiEnrollmentConfig}"`;

const INDEXED_COLUMNS = ["renewedFromCertificateId", "renewedByCertificateId", "renewBeforeDays"];
const REFERENCE_COLUMNS = ["renewedFromCertificateId", "renewedByCertificateId"];

// The names Knex gave them in upstream's migration.
const nameOf = (column: string, kind: "index" | "foreign"): string =>
  `${TableName.Certificate}_${column}_${kind}`.toLowerCase();

function connectionUrl(knex: Knex): string {
  const { host, port, user, password, database, ssl } = knex.client.config.connection;
  const url = new URL("postgres://localhost");
  url.username = user ?? "";
  url.password = password ?? "";
  url.port = String(port ?? "");
  url.pathname = `/${database}`;
  if (host) url.searchParams.set("host", host);
  if (ssl) url.searchParams.set("sslmode", "require");
  return url.toString();
}

async function withStrongLock(client: Client, sql: string): Promise<void> {
  await client.query(`SET lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
  for (let attempt = 1; ; attempt++) {
    try {
      await client.query(sql);
      break;
    } catch (error) {
      if (errorCode(error) !== LOCK_NOT_AVAILABLE || attempt === LOCK_ATTEMPTS) throw error;
      await defaultSleep(LOCK_RETRY_MS);
    }
  }
  // What follows waits without holding up writes, for as long as it takes.
  await client.query("SET lock_timeout = 0");
}

async function fillRenewBeforeDays(client: Client, url: string): Promise<void> {
  await client.query(CREATE_BACKFILL_VIEW);
  await runBackfill({
    url,
    plan: {
      id: BACKFILL_ID,
      table: BACKFILL_VIEW,
      key: "key",
      set: `"renewBeforeDays" = "autoRenewDays"`,
      where: `"renewBeforeDays" IS DISTINCT FROM "autoRenewDays"`,
      batchSize: 1000
    }
  });
  await withStrongLock(client, `DROP VIEW "${BACKFILL_VIEW}"`);
}

async function addReference(client: Client, column: string): Promise<void> {
  const name = nameOf(column, "foreign");
  const existing = await client.query("SELECT 1 FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2", [
    TableName.Certificate,
    name
  ]);
  if (existing.rowCount === 0) {
    await withStrongLock(
      client,
      `ALTER TABLE "${TableName.Certificate}" ADD CONSTRAINT "${name}" FOREIGN KEY ("${column}")
       REFERENCES "${TableName.Certificate}" ("id") ON DELETE SET NULL NOT VALID`
    );
  }
  await client.query(`ALTER TABLE "${TableName.Certificate}" VALIDATE CONSTRAINT "${name}"`);
}

// Every step can be repeated, so a migration that was interrupted starts again from the top.
export async function up(knex: Knex): Promise<void> {
  const url = connectionUrl(knex);
  const client = await connect(url);
  try {
    await withStrongLock(client, ADD_CONFIG_COLUMN);
    await client.query(CREATE_SYNC_FUNCTION);
    await withStrongLock(client, CREATE_SYNC_TRIGGER);
    await fillRenewBeforeDays(client, url);

    await withStrongLock(client, ADD_CERTIFICATE_COLUMNS);
    for (const column of INDEXED_COLUMNS) {
      const name = nameOf(column, "index");
      await ensureIndex({
        client,
        name,
        createSql: `CREATE INDEX CONCURRENTLY "${name}" ON "${TableName.Certificate}" ("${column}")`,
        waitMs: INDEX_WAIT_MS
      });
    }
    for (const column of REFERENCE_COLUMNS) await addReference(client, column);
  } finally {
    await close(client);
  }
}

// The release before works with everything `up` adds, and the new columns may hold data by now, so all of it stays.
// Only the record of the backfill goes, so that `up` looks at every row again.
export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable("nightferry_backfill")) {
    await knex("nightferry_backfill").where({ id: BACKFILL_ID }).del();
  }
}
