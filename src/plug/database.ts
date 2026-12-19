import type { Client } from "pg";
import { migrateTo } from "../../target/event-outbox/migrate.ts";
import { eventOutbox } from "../../target/event-outbox/target.ts";
import { runBackfill, type BackfillPlan } from "../backfill/backfill.ts";
import { quoteIdent } from "../rehearsal/copy.ts";
import { close, connect, databaseUrl } from "../rehearsal/db.ts";

export const DEFAULT_URL = "postgres://postgres@127.0.0.1:55433/postgres";
export const DEFAULT_DATABASE = "nf_plug";
/** Held by the parent so that the night stops in the middle of one UPDATE, and not a moment before or after it. */
export const GATE_LOCK = 771_204;

const OWN_NAME = /^nf_plug(?:_[a-z0-9_]{1,50})?$/;
const BACKFILL_SESSION = "nf_plug_backfill_";
const MIN_BATCH = 10;
const BATCHES = 100;

/** What was seeded. Written last, so a database without it was never finished. */
export interface Seeded {
  rows: number;
  /** Rows that had no eventId when the seed was done. */
  missing: number;
  batchSize: number;
  /** The batch in which the automatic run pulls the plug. */
  gateBatch: number;
}

export function requireOwnName(name: string): string {
  if (!OWN_NAME.test(name)) {
    throw new Error(`refusing to touch database ${JSON.stringify(name)}: this test owns only nf_plug and nf_plug_*`);
  }
  return name;
}

export async function withClient<T>(url: string, use: (client: Client) => Promise<T>): Promise<T> {
  const client = await connect(url);
  try {
    return await use(client);
  } finally {
    await close(client);
  }
}

/** The session name is how the triggers tell the writes of the backfill from those of the app, and one night from the next. */
export function backfillUrl(url: string, night: number): string {
  const named = new URL(url);
  named.searchParams.set("application_name", `${BACKFILL_SESSION}${night}`);
  return named.toString();
}

export const planFor = (batchSize: number): BackfillPlan => ({
  id: "event-outbox-event-id",
  table: "event_outbox",
  key: "id",
  set: `"eventId" = gen_random_uuid()`,
  where: `"eventId" IS NULL`,
  batchSize,
});

export async function dropDatabase(admin: Client, name: string): Promise<void> {
  await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(requireOwnName(name))} WITH (FORCE)`);
}

/** Undefined when there is no database of that name, or one whose seeding was cut off. */
export async function readSeeded(admin: Client, adminUrl: string, name: string): Promise<Seeded | undefined> {
  const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [requireOwnName(name)]);
  if (rowCount === 0) return undefined;
  return withClient(databaseUrl(adminUrl, name), async (client) => {
    const { rows: found } = await client.query<{ there: boolean }>("SELECT to_regclass('plug_seed') IS NOT NULL AS there");
    if (!found[0]?.there) return undefined;
    const { rows } = await client.query<Seeded>(
      `SELECT rows, missing, batch_size AS "batchSize", gate_batch AS "gateBatch" FROM plug_seed`,
    );
    return rows[0];
  });
}

/** A row without an eventId in the middle of the batch; every fourth row has one. */
function gateRow(batch: number, batchSize: number): number {
  const middle = (batch - 1) * batchSize + Math.ceil(batchSize / 2);
  return middle % 4 === 0 ? middle + 1 : middle;
}

const ledgerSql = (gate: number): string => `
  CREATE TABLE plug_seed (rows int, missing int, batch_size int, gate_batch int);
  CREATE TABLE plug_nights (night int PRIMARY KEY, ended text);
  CREATE TABLE plug_batches (night int, batch int, last_key bigint);
  CREATE TABLE plug_writes (night int, row_id bigint);
  CREATE TABLE plug_writers (session int PRIMARY KEY, attempts int, errors int, codes text, finished boolean);
  CREATE TABLE plug_checks (night int, missing int);

  CREATE FUNCTION plug_night() RETURNS int LANGUAGE sql STABLE AS
    $$ SELECT substring(current_setting('application_name') FROM '^${BACKFILL_SESSION}([0-9]+)$')::int $$;

  CREATE FUNCTION plug_record_write() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN INSERT INTO plug_writes VALUES (plug_night(), NEW.id); RETURN NULL; END $$;
  CREATE TRIGGER plug_record_write AFTER UPDATE ON event_outbox
    FOR EACH ROW WHEN (plug_night() IS NOT NULL) EXECUTE FUNCTION plug_record_write();

  CREATE FUNCTION plug_record_batch() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN INSERT INTO plug_batches VALUES (plug_night(), NEW.batches, NEW.last_key::bigint); RETURN NULL; END $$;
  CREATE TRIGGER plug_record_batch AFTER UPDATE ON nightferry_backfill
    FOR EACH ROW WHEN (NEW.batches > OLD.batches) EXECUTE FUNCTION plug_record_batch();

  CREATE FUNCTION plug_gate() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN PERFORM pg_advisory_xact_lock(${GATE_LOCK}); RETURN NEW; END $$;
  CREATE TRIGGER plug_gate BEFORE UPDATE ON event_outbox
    FOR EACH ROW WHEN (NEW.id = ${gate} AND plug_night() IS NOT NULL) EXECUTE FUNCTION plug_gate();`;

/** Drops the database and builds it again: the outbox at its second migration, three rows in four without an eventId. */
export async function seedDatabase(admin: Client, adminUrl: string, name: string, rows: number): Promise<Seeded> {
  await dropDatabase(admin, name);
  await admin.query(`CREATE DATABASE ${quoteIdent(name)} TEMPLATE template0`);
  const url = databaseUrl(adminUrl, name);
  const batchSize = Math.max(MIN_BATCH, Math.ceil(rows / BATCHES));
  const gateBatch = Math.floor(Math.ceil(rows / batchSize) / 3) + 1;
  await migrateTo(url, eventOutbox.before);
  // On the empty table this writes nothing, but it makes the progress table that a trigger has to sit on.
  await runBackfill({ url, plan: { ...planFor(batchSize), id: "makes-the-progress-table" } });
  await eventOutbox.seed(url, rows);
  return withClient(url, async (client) => {
    await client.query("DELETE FROM nightferry_backfill");
    await client.query(`UPDATE event_outbox SET "eventId" = gen_random_uuid() WHERE id % 4 = 0`);
    await client.query(ledgerSql(gateRow(gateBatch, batchSize)));
    const { rows: seeded } = await client.query<Seeded>(
      `INSERT INTO plug_seed SELECT count(*), count(*) FILTER (WHERE "eventId" IS NULL), $1::int, $2::int FROM event_outbox
       RETURNING rows, missing, batch_size AS "batchSize", gate_batch AS "gateBatch"`,
      [batchSize, gateBatch],
    );
    return seeded[0]!;
  });
}
