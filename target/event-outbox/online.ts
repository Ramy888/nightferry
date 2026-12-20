import type { Knex } from "knex";

import { databaseUrl } from "../../src/rehearsal/db.ts";
import { TableName } from "./src/schema.ts";

/**
 * Gives every row that is written without an `idempotencyKey` its `eventId` as one. A key that a writer chose itself
 * stays: the default fills `eventId` before this runs, so copying it always would overwrite such keys with random ids.
 */
export async function syncIdempotencyKey(trx: Knex.Transaction): Promise<void> {
  await trx.raw(`
    CREATE OR REPLACE FUNCTION sync_event_outbox_idempotency_key() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'UPDATE' THEN
        IF NEW."idempotencyKey" = OLD."eventId"::text THEN
          NEW."idempotencyKey" := NULL;
        END IF;
      END IF;
      NEW."idempotencyKey" := COALESCE(NEW."idempotencyKey", NEW."eventId"::text);
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await trx.raw(`
    CREATE OR REPLACE TRIGGER sync_event_outbox_idempotency_key
    BEFORE INSERT OR UPDATE OF "eventId", "idempotencyKey" ON "${TableName.EventOutbox}"
    FOR EACH ROW EXECUTE FUNCTION sync_event_outbox_idempotency_key()
  `);
}

export async function dropIdempotencyKeySync(trx: Knex.Transaction): Promise<void> {
  await trx.raw(`DROP TRIGGER IF EXISTS sync_event_outbox_idempotency_key ON "${TableName.EventOutbox}"`);
  await trx.raw("DROP FUNCTION IF EXISTS sync_event_outbox_idempotency_key()");
}

/** The address `knex` connects to, for `runBackfill`, which opens a connection of its own. */
export function connectionUrl(knex: Knex): string {
  // Knex hides the password from enumeration, so it is read by name.
  const { connectionString, database, password, ssl, ...rest }: Record<string, unknown> = knex.client.connectionSettings;
  if (typeof connectionString === "string") return connectionString;
  // What a connection string said about TLS is still there as strings, such as `sslmode`.
  if (typeof ssl === "object" && ssl !== null && !Object.keys(rest).some((key) => key.startsWith("ssl"))) {
    throw new Error("the backfill cannot take over an ssl object: give Knex a connection string with sslmode instead");
  }
  const url = new URL(databaseUrl("postgres:///", typeof database === "string" ? database : ""));
  for (const [key, value] of Object.entries({ ...rest, password })) {
    if (typeof value === "string" || typeof value === "number") url.searchParams.set(key, String(value));
  }
  if (typeof ssl === "boolean") url.searchParams.set("ssl", ssl ? "1" : "0");
  return url.toString();
}
