import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareSchemas, readSchema } from "../../src/judge/schema.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import * as contract from "../../target/certificate-ca-version/contract/20240802181856_drop-ca-cert-syncs.ts";
import * as migration from "../../target/certificate-ca-version/migrations/20240802181855_ca-cert-version.ts";
import { SYNCS } from "../../target/certificate-ca-version/online.ts";
import { certificateCaVersion } from "../../target/certificate-ca-version/target.ts";
import { newWriters, oldWriters } from "../../target/certificate-ca-version/writers.ts";
import { migrateTo } from "../../target/migrate.ts";
import { idOf } from "../../target/seeding.ts";
import { sleep, waitUntil } from "../rehearsal/support.ts";
import { dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_target_certificate_ca_version_online";
const ORIGINAL = "nf_test_target_certificate_ca_version_original";
const KEY = "certificates_cacertid_foreign";
const SAME = { missing: [], loosened: [], destroyed: [] };

let url: string;
let db: Knex;

beforeEach(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, certificateCaVersion.migrations, certificateCaVersion.before);
  // More certificates than one batch takes.
  await certificateCaVersion.seed(url, 2500);
  db = knex({ client: "pg", connection: url });
});
afterEach(() => db.destroy());
afterAll(async () => {
  await dropTargetDatabase(DATABASE);
  await dropTargetDatabase(ORIGINAL);
});

const schema = () => withClient(url, readSchema);

const write = async (client: Client, writers: WriteStatement[], n: number) => {
  for (const { name, sql, params } of writers) {
    expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);
  }
};

const sendBoth = (n: number) =>
  withClient(url, async (client) => {
    await write(client, oldWriters, n);
    await write(client, newWriters, n);
  });

/** What the target's agree queries count, besides the seeded certificates that remain. */
const disagreeing = async (): Promise<number[]> => {
  const counts: number[] = [];
  for (const { sql } of certificateCaVersion.agree.slice(0, 4)) counts.push((await db.raw(sql)).rows[0].n);
  return counts;
};

const NONE = [0, 0, 0, 0];

const firstRow = async (sql: string, bindings: string[] = []): Promise<Record<string, unknown>> => (await db.raw(sql, bindings)).rows[0];

const triggerNames = async (): Promise<string[]> =>
  (await db.raw(`SELECT tgname FROM pg_trigger WHERE tgname LIKE 'sync\\_%' ORDER BY tgname COLLATE "C"`)).rows.map(
    ({ tgname }: { tgname: string }) => tgname,
  );

const ALL_SYNCS = SYNCS.map(({ name }) => name).sort((a, b) => Number(a > b) - Number(a < b));

const keyValidated = async () =>
  (await schema()).certificates!.constraints.filter(({ definition }) => definition.startsWith('FOREIGN KEY ("caCertId")')).map(({ validated }) => validated);

const snapshot = async () => ({
  schema: await schema(),
  rows: [
    (await db.raw(`SELECT "id", "version", "caSecretId" FROM certificate_authority_certs ORDER BY "id"`)).rows,
    (await db.raw(`SELECT "id", "activeCaCertId" FROM certificate_authorities WHERE "activeCaCertId" IS NOT NULL ORDER BY "id"`)).rows,
    (await db.raw(`SELECT "id", "caCertId" FROM certificates ORDER BY "id"`)).rows,
  ],
});

// Another transaction holds ROW EXCLUSIVE on certificates, as a write of the app does, until `use` has written.
const whileAppWrites = (use: (client: Client) => Promise<unknown>) =>
  withClient(url, (holder) =>
    withClient(url, async (other) => {
      await holder.query("BEGIN; LOCK TABLE certificates IN ROW EXCLUSIVE MODE");
      const settled = Promise.allSettled([migration.up(db)]);
      try {
        await waitUntil("the migration to wait for a lock on certificates", async () => {
          const { rowCount } = await other.query(
            `SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'relation'`,
          );
          return rowCount === 1;
        });
        await use(other);
      } finally {
        await holder.query("COMMIT");
      }
      return (await settled)[0];
    }),
  );

describe("the version migration on a running app", () => {
  it("delivers everything upstream's migration does, and the contract step takes none of it away", async () => {
    const before = await schema();
    const originalUrl = await freshDatabase(ORIGINAL);
    await migrateTo(originalUrl, "test/judge/originals/certificate-ca-version", "latest");
    const original = await withClient(originalUrl, readSchema);

    await migrateTo(url, certificateCaVersion.migrations, "latest");
    expect(compareSchemas({ before, original, rewritten: await schema() })).toEqual(SAME);

    await contract.up(db);
    expect(compareSchemas({ before, original, rewritten: await schema() })).toEqual(SAME);
  });

  it("fills every new column, over several batches, so that every agree query answers 0", async () => {
    expect(await triggerNames()).toEqual([]);

    await migration.up(db);

    expect(await triggerNames()).toEqual(ALL_SYNCS);
    expect(await disagreeing()).toEqual(NONE);
    expect(await firstRow(`SELECT count(DISTINCT "caCertId")::int AS n, count(*)::int AS rows FROM certificates`)).toEqual({ n: 40, rows: 2500 });
    const { columns } = (await schema()).certificate_authority_certs!;
    expect([columns.version, columns.caSecretId]).toMatchObject([{ nullable: false }, { nullable: false }]);
  });

  it("stops before the key is required while a certificate has none, and finishes when run again", async () => {
    await migration.up(db);
    await db.raw(`ALTER TABLE certificate_authority_certs ALTER COLUMN "caSecretId" DROP NOT NULL`);
    await db.raw(`ALTER TABLE certificate_authority_certs DISABLE TRIGGER sync_certificate_authority_certs_to_casecretid`);
    await db.raw(`UPDATE certificate_authority_certs SET "caSecretId" = NULL WHERE "id" = ?`, [idOf("authorityCert", 1)]);
    await db.raw(`ALTER TABLE certificate_authority_certs ENABLE TRIGGER sync_certificate_authority_certs_to_casecretid`);
    await db.raw(`DELETE FROM certificate_authority_secret WHERE "id" = ?`, [idOf("authoritySecret", 1)]);

    await expect(migration.up(db)).rejects.toMatchObject({ code: "23514" });

    await db.raw(`INSERT INTO certificate_authority_secret ("caId", "encryptedPrivateKey") VALUES (?, '\\x00')`, [idOf("authority", 1)]);
    await migration.up(db);
    expect((await schema()).certificate_authority_certs!.columns.caSecretId).toMatchObject({ nullable: false });
    expect(await disagreeing()).toEqual(NONE);
  });

  it("lets the running release write while it waits for a long transaction on certificates", async () => {
    const outcome = await whileAppWrites(async (client) => {
      await client.query("SET lock_timeout = '250ms'");
      // Long enough for the migration to queue for its lock again.
      for (let n = 1; n <= 20; n++) {
        await write(client, oldWriters, n);
        await sleep(50);
      }
    });

    expect(outcome).toMatchObject({ status: "fulfilled" });
    expect(await disagreeing()).toEqual(NONE);
  });

  it("validates a foreign key that an interrupted run left NOT VALID", async () => {
    await migration.up(db);
    await db.raw(`ALTER TABLE certificates DROP CONSTRAINT ${KEY}`);
    await db.raw(`ALTER TABLE certificates ADD CONSTRAINT ${KEY} FOREIGN KEY ("caCertId") REFERENCES certificate_authority_certs (id) NOT VALID`);
    expect(await keyValidated()).toEqual([false]);

    await migration.up(db);

    expect(await keyValidated()).toEqual([true]);
  });

  it("makes the version required when an interrupted run left only an unvalidated check", async () => {
    await migration.up(db);
    await db.raw(`ALTER TABLE certificate_authority_certs ALTER COLUMN "version" DROP NOT NULL`);
    await db.raw(`ALTER TABLE certificate_authority_certs ADD CONSTRAINT certificate_authority_certs_version_not_null CHECK ("version" IS NOT NULL) NOT VALID`);

    await migration.up(db);

    const { columns, constraints } = (await schema()).certificate_authority_certs!;
    expect(columns.version).toMatchObject({ nullable: false });
    expect(constraints.filter(({ definition }) => definition.startsWith("CHECK"))).toEqual([]);
  });

  it("changes nothing when it runs again after it finished", async () => {
    await migration.up(db);
    const finished = await snapshot();

    await migration.up(db);

    expect(await snapshot()).toEqual(finished);
  });

  it("goes back without losing a value, also when repeated, and the running release goes on", async () => {
    await migration.up(db);
    await sendBoth(1);
    const kept = (await snapshot()).rows;

    await migration.down(db);
    await migration.down(db);

    const { certificate_authority_certs: certs, certificates } = await schema();
    expect([certs!.columns.version, certs!.columns.caSecretId, certificates!.columns.caCertId]).toMatchObject([
      { nullable: true },
      { nullable: true },
      { nullable: true },
    ]);
    expect(certificates!.constraints.filter(({ kind }) => kind === "foreign key")).toHaveLength(1);
    expect(await triggerNames()).toEqual([]);
    expect((await snapshot()).rows).toEqual(kept);
    await withClient(url, (client) => write(client, oldWriters, 2));

    await migration.up(db);
    expect(await disagreeing()).toEqual(NONE);
  });
});

describe("the two releases side by side", () => {
  beforeEach(() => migration.up(db));

  it("both write, and every agree query answers 0", async () => {
    for (const n of [1, 2, 3]) await sendBoth(n);

    expect(await disagreeing()).toEqual(NONE);
  });

  it("gives a certificate the running release imports the first version, its authority's key, and makes it active", async () => {
    await withClient(url, (client) => write(client, oldWriters, 1));
    const authority = idOf("pendingAuthority", 2);

    const cert = await firstRow(`SELECT "id", "version", "caSecretId" FROM certificate_authority_certs WHERE "caId" = ?`, [authority]);

    expect(cert).toMatchObject({ version: 1, caSecretId: idOf("pendingSecret", 2) });
    expect(await firstRow(`SELECT "activeCaCertId" FROM certificate_authorities WHERE "id" = ?`, [authority])).toEqual({ activeCaCertId: cert.id });
  });

  it("has a certificate the running release issues name the active certificate of its authority", async () => {
    const authority = idOf("authority", 2);
    const renewed = await firstRow(
      `INSERT INTO certificate_authority_certs ("caId", "encryptedCertificate", "encryptedCertificateChain", "version", "caSecretId")
       VALUES (?, '\\x00', '\\x00', 2, ?) RETURNING "id"`,
      [authority, idOf("authoritySecret", 2)],
    );
    await db.raw(`UPDATE certificate_authorities SET "activeCaCertId" = ? WHERE "id" = ?`, [renewed.id as string, authority]);

    await withClient(url, (client) => write(client, oldWriters, 1));

    expect(await firstRow(`SELECT "caCertId" FROM certificates ORDER BY "createdAt" DESC LIMIT 1`)).toEqual({ caCertId: renewed.id });
  });

  it("gives a new authority's certificate the key stored before it, and refuses one with no key yet", async () => {
    const authority = idOf("newAuthority", 1);
    const insertCert = `INSERT INTO certificate_authority_certs ("caId", "encryptedCertificate", "encryptedCertificateChain") VALUES (?, '\\x00', '\\x00')`;

    await expect(db.raw(insertCert, [authority])).rejects.toMatchObject({ code: "23502" });

    await db.raw(`INSERT INTO certificate_authority_secret ("caId", "encryptedPrivateKey") VALUES (?, '\\x00')`, [authority]);
    await db.raw(insertCert, [authority]);
    const key = await firstRow(`SELECT "id" FROM certificate_authority_secret WHERE "caId" = ?`, [authority]);
    expect(await firstRow(`SELECT "caSecretId" FROM certificate_authority_certs WHERE "caId" = ?`, [authority])).toEqual({ caSecretId: key.id });
    expect(await disagreeing()).toEqual(NONE);
  });

  it("keeps what the next release writes itself", async () => {
    await withClient(url, (client) => write(client, newWriters, 1));

    expect(await firstRow(`SELECT count(*)::int AS n FROM certificate_authority_certs WHERE "version" = 2`)).toEqual({ n: 1 });
    expect(await disagreeing()).toEqual(NONE);
  });
});

describe("the contract step", () => {
  beforeEach(() => migration.up(db));

  it("drops the triggers, and the next release goes on while the running one no longer can", async () => {
    await contract.up(db);
    await contract.up(db);

    expect(await triggerNames()).toEqual([]);
    expect((await schema()).certificate_authority_certs!.columns.caSecretId).toMatchObject({ nullable: false });
    await withClient(url, async (client) => {
      await write(client, newWriters, 1);
      await expect(client.query(oldWriters[0]!.sql, oldWriters[0]!.params?.(2))).rejects.toMatchObject({ code: "23502" });
    });
  });

  it("brings the triggers back, and the running release goes on", async () => {
    await contract.up(db);

    await contract.down(db);

    expect(await triggerNames()).toEqual(ALL_SYNCS);
    expect((await schema()).certificate_authority_certs!.columns.caSecretId).toMatchObject({ nullable: false });
    await withClient(url, (client) => write(client, oldWriters, 1));
    expect(await disagreeing()).toEqual(NONE);
  });
});
