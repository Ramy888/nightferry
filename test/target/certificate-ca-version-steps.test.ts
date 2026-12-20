import { randomUUID } from "node:crypto";
import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect } from "../../src/rehearsal/db.ts";
import * as contract from "../../target/certificate-ca-version/contract/20240802181901_ca-cert-version-drop-triggers.ts";
import * as columns from "../../target/certificate-ca-version/migrations/20240802181855_ca-cert-version.ts";
import * as triggers from "../../target/certificate-ca-version/migrations/20240802181856_ca-cert-version-triggers.ts";
import * as backfill from "../../target/certificate-ca-version/migrations/20240802181857_ca-cert-version-backfill.ts";
import * as manyPerAuthority from "../../target/certificate-ca-version/migrations/20240802181858_ca-cert-version-many-per-authority.ts";
import * as notNull from "../../target/certificate-ca-version/migrations/20240802181859_ca-cert-version-not-null.ts";
import * as foreignKeys from "../../target/certificate-ca-version/migrations/20240802181900_ca-cert-version-foreign-keys.ts";
import { alterOnline, connectionUrl } from "../../target/certificate-ca-version/online.ts";
import { certificateCaVersion as target } from "../../target/certificate-ca-version/target.ts";
import { migrateTo } from "../../target/migrate.ts";
import { idOf } from "../../target/seeding.ts";
import { dropTargetDatabase, freshDatabase, PREFIX } from "./support.ts";

const DATABASE = `${PREFIX}ca_version_steps`;
const STEPS = [columns, triggers, backfill, manyPerAuthority, notNull, foreignKeys];
const LIMIT = { timeout: 60_000 };

const CERT = `INSERT INTO certificate_authority_certs ("caId", "encryptedCertificate", "encryptedCertificateChain")
              VALUES ($1, 'cert', 'chain') RETURNING *`;
const KEY = `INSERT INTO certificate_authority_secret ("caId", "encryptedPrivateKey") VALUES ($1, 'key') RETURNING *`;
const RENEWED = `INSERT INTO certificate_authority_certs ("caId", "encryptedCertificate", "encryptedCertificateChain", version, "caSecretId")
                 VALUES ($1, 'cert', 'chain', 2, $2) RETURNING *`;
const ACTIVATE = `UPDATE certificate_authorities SET "activeCaCertId" = $2 WHERE id = $1`;

let db: Knex;
let client: Client;

async function one(sql: string, ...values: unknown[]): Promise<Record<string, unknown>> {
  const { rows } = await client.query<Record<string, unknown>>(sql, values);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

const count = async (from: string): Promise<unknown> => (await one(`SELECT count(*)::int AS n FROM ${from}`)).n;
const authority = (id: string) => one("SELECT * FROM certificate_authorities WHERE id = $1", id);

/** Issues a certificate the way the running release does. */
const issue = (caId: string) =>
  one(
    `INSERT INTO certificates ("caId", status, "serialNumber", "friendlyName", "commonName", "notBefore", "notAfter")
     VALUES ($1, 'active', $2, 'a', 'a', now(), now()) RETURNING *`,
    caId,
    randomUUID(),
  );

/** Stores the certificate of a new root authority and then its key, as `createCa` of the running release does. */
async function createRoot(caId: string): Promise<void> {
  await client.query("BEGIN");
  await client.query(CERT, [caId]);
  await client.query(KEY, [caId]);
  await client.query("COMMIT");
  const secret = await one(`SELECT * FROM certificate_authority_secret WHERE "caId" = $1`, caId);
  const cert = await one(`SELECT * FROM certificate_authority_certs WHERE "caId" = $1`, caId);
  expect(secret.encryptedPrivateKey).toEqual(Buffer.from("key"));
  expect(cert).toMatchObject({ version: 1, caSecretId: secret.id });
  expect((await authority(caId)).activeCaCertId).toBe(cert.id);
}

const agrees = async (): Promise<void> => {
  for (const { name, sql } of target.agree) expect((await one(sql)).n, name).toBe(0);
};

beforeAll(async () => {
  const url = await freshDatabase(DATABASE);
  await migrateTo(url, target.migrations, target.before);
  await target.seed(url, 2500);
  db = knex({ client: "pg", connection: url });
  client = await connect(url);
});

afterAll(async () => {
  await client.end();
  await db.destroy();
  await dropTargetDatabase(DATABASE);
});

// In order, on one database.
describe("the steps of certificate-ca-version", () => {
  it("fill what the running release adds before the old rows are filled", LIMIT, async () => {
    for (const step of [columns, triggers]) {
      await step.up(db);
      await step.up(db);
    }
    await createRoot(idOf("newAuthority", 1));
    expect((await issue(idOf("newAuthority", 1))).caCertId).toBe((await authority(idOf("newAuthority", 1))).activeCaCertId);
    expect((await issue(idOf("authority", 1))).caCertId).toBe(idOf("authorityCert", 1));
  });

  it("refuse to require a column that has an empty row", LIMIT, async () => {
    await expect(notNull.up(db)).rejects.toThrow('40 rows: "version" of certificate_authority_certs is still empty');
  });

  it("fill the old rows in batches, after an interruption too, and leave no view or index", LIMIT, async () => {
    // What a run that was killed while it filled the last table leaves.
    await client.query("CREATE INDEX ca_version_key_certificates ON certificates (uuid_hash_extended(id, 0))");
    await client.query(`CREATE VIEW ca_version_fill_certificates AS SELECT *, uuid_hash_extended(id, 0) AS "fillKey" FROM certificates`);
    await backfill.up(db);
    await backfill.up(db);
    await agrees();
    expect(await count(`nightferry_backfill WHERE table_name = 'ca_version_fill_certificates' AND batches = 3`)).toBe(1);
    expect(await count("pg_class WHERE relname LIKE 'ca\\_version\\_%'")).toBe(0);
  });

  it("can each run again when Knex did not record them", LIMIT, async () => {
    for (const step of [manyPerAuthority, notNull, foreignKeys]) {
      await step.up(db);
      await step.up(db);
    }
    expect(await count("pg_constraint WHERE NOT convalidated OR conname LIKE 'ca\\_version\\_%'")).toBe(0);
    await agrees();
  });

  it("let the running release store a certificate before its key when a key is required", LIMIT, () => createRoot(idOf("newAuthority", 2)));

  it("can be undone and done again while no authority has a second certificate", LIMIT, async () => {
    for (const step of STEPS.toReversed()) await step.down(db);
    const added = "('activeCaCertId', 'version', 'caSecretId', 'caCertId')";
    expect(await count(`information_schema.columns WHERE table_schema = 'public' AND column_name IN ${added}`)).toBe(0);
    await expect(client.query(KEY, [idOf("authority", 1)])).rejects.toMatchObject({ code: "23505" });
    for (const step of STEPS) await step.up(db);
    await agrees();
  });

  it("name the active certificate for what the running release issues after a renewal", LIMIT, async () => {
    const caId = idOf("authority", 3);
    const renewed = await one(RENEWED, caId, idOf("authoritySecret", 3));
    expect((await issue(caId)).caCertId).toBe(idOf("authorityCert", 3));
    await client.query(ACTIVATE, [caId, renewed.id]);
    expect((await issue(caId)).caCertId).toBe(renewed.id);
    await expect(manyPerAuthority.down(db)).rejects.toThrow("1 rows: certificate_authority_certs has more than one row");
  });

  it("still let an authority be deleted with all that belongs to it", LIMIT, async () => {
    const caId = idOf("newAuthority", 2);
    await issue(caId);
    await client.query("DELETE FROM certificate_authorities WHERE id = $1", [caId]);
    expect(await count(`certificates WHERE "caId" = '${caId}'`)).toBe(0);
  });

  it("leave the next release working when the contract drops the triggers, not before every key is there", LIMIT, async () => {
    const waiting = idOf("newAuthority", 4);
    await client.query(CERT, [waiting]);
    await expect(contract.up(db)).rejects.toThrow("1 rows: an empty key still stands in");
    await client.query(KEY, [waiting]);
    await contract.up(db);
    await contract.up(db);
    expect(await count("pg_proc WHERE proname LIKE 'ca\\_version\\_%'")).toBe(0);
    for (const { name, sql, params } of target.newWriters) {
      expect((await client.query(sql, params?.(10))).rowCount, name).toBe(1);
    }
    await expect(issue(idOf("authority", 1))).rejects.toMatchObject({ code: "23502" });
    await expect(contract.down()).rejects.toThrow("to bring the triggers back");
  });
});

describe("alterOnline", () => {
  const change = { tables: ["projects"], statements: ["ALTER TABLE projects ADD COLUMN IF NOT EXISTS extra integer"] };

  it("gives way to a writer, and is done when that is", LIMIT, async () => {
    await client.query("BEGIN");
    await client.query("LOCK TABLE projects IN ROW EXCLUSIVE MODE");
    await expect(alterOnline(db, { ...change, attempts: 2 })).rejects.toMatchObject({ code: "55P03" });
    const altered = alterOnline(db, change);
    await client.query("COMMIT");
    await altered;
    expect(await count("information_schema.columns WHERE table_name = 'projects' AND column_name = 'extra'")).toBe(1);
  });

  it("does not try again after another error", () =>
    expect(alterOnline(db, { tables: ["projects"], statements: ["ALTER TABLE projects DROP COLUMN missing"] })).rejects.toMatchObject({ code: "42703" }));
});

describe("connectionUrl", () => {
  const urlOf = async (connection: string | Knex.PgConnectionConfig): Promise<string> => {
    const other = knex({ client: "pg", connection });
    const url = connectionUrl(other);
    await other.destroy();
    return url;
  };

  it.each([
    "postgres://some%40one@db.example.com:5433/app?application_name=migration",
    "postgres://app@localhost:5432/app",
  ])("gives back %s", async (url) => expect(await urlOf(url)).toBe(url));

  it("fills in the host and port that a configuration leaves out, and takes its connection string whole", async () => {
    expect(await urlOf({ user: "app", database: "app" })).toBe("postgres://app@localhost:5432/app");
    expect(await urlOf({ connectionString: "postgres://db/app" })).toBe("postgres://db/app");
  });
});
