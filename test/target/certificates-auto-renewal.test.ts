import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { judgeMigration } from "../../src/judge/judge.ts";
import { readSchema, type Schema } from "../../src/judge/schema.ts";
import { templateName } from "../../src/judge/template.ts";
import * as contract from "../../target/certificates/contract/20251021112357_drop-auto-renew-days.ts";
import { idOf } from "../../target/certificates/ids.ts";
import { migrateTo } from "../../target/certificates/migrate.ts";
import { down, up } from "../../target/certificates/migrations/20251021112356_add-certificate-auto-renewal.ts";
import { connectionUrl, withShortLock } from "../../target/certificates/online.ts";
import { seed } from "../../target/certificates/seed.ts";
import { certificates } from "../../target/certificates/target.ts";
import { adminUrl, CERT_MIGRATIONS, dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_cert_auto_renewal";
const JUDGE_PREFIX = "nf_test_cert_judge_";
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CONFIGS = "pki_api_enrollment_configs";

let url: string;
let db: Knex;
let base: Schema;

const query = async <T extends object>(sql: string, params: unknown[] = []): Promise<T[]> =>
  withClient(url, async (c: Client) => (await c.query<T>(sql, params)).rows);

interface Setting {
  autoRenewDays: number | null;
  renewBeforeDays: number | null;
}

const both = (days: number | null): Setting => ({ autoRenewDays: days, renewBeforeDays: days });

const settings = (): Promise<{ id: string; days: number | null; updatedAt: Date }[]> =>
  query(`SELECT id, "autoRenewDays" AS days, "updatedAt" FROM ${CONFIGS} ORDER BY id`);

const differing = (): Promise<object[]> =>
  query(`SELECT id FROM ${CONFIGS} WHERE "autoRenewDays" IS DISTINCT FROM "renewBeforeDays"`);

const schema = (): Promise<Schema> => withClient(url, readSchema);

async function expectComplete(): Promise<void> {
  const { certificates: table, [CONFIGS]: configs } = await schema();
  expect(Object.keys(configs!.columns)).toEqual(expect.arrayContaining(["autoRenewDays", "renewBeforeDays"]));
  expect(configs!.triggers).toHaveLength(2);
  expect(table!.constraints.filter(({ validated }) => !validated)).toEqual([]);
  expect(table!.constraints.filter(({ definition }) => definition.includes("REFERENCES certificates(id)"))).toHaveLength(2);
  expect(table!.indexes.filter(({ valid }) => !valid)).toEqual([]);
  for (const column of ["renewBeforeDays", "renewedByCertificateId", "renewedFromCertificateId"]) {
    expect(table!.indexes.filter(({ definition }) => definition === `btree ("${column}")`)).toHaveLength(1);
  }
  expect(await differing()).toEqual([]);
  expect(await query("SELECT 1 FROM pg_views WHERE schemaname = 'public'")).toEqual([]);
}

// A rollback keeps the new columns, so a first run has to be set up by dropping them, which takes their keys and indexes.
async function backToBase(): Promise<void> {
  await down(db);
  const added = Object.keys((await schema()).certificates!.columns).filter((name) => !(name in base.certificates!.columns));
  if (added.length > 0) {
    await query(`ALTER TABLE certificates ${added.map((name) => `DROP COLUMN "${name}"`).join(", ")}`);
  }
  await query(`ALTER TABLE ${CONFIGS} DROP COLUMN IF EXISTS "renewBeforeDays"`);
}

beforeAll(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, CERT_MIGRATIONS.base);
  await seed(url, 1000);
  await query(`UPDATE ${CONFIGS} SET "autoRenew" = "autoRenew"`);
  base = await schema();
  db = knex({ client: "pg", connection: url });
});

afterAll(async () => {
  await db?.destroy();
  await dropTargetDatabase(DATABASE);
});

describe("filling renewBeforeDays", () => {
  it("copies every setting and leaves updatedAt as it was", async () => {
    const before = await settings();
    expect(before.filter(({ days }) => days !== null)).toHaveLength(50);

    await up(db);

    expect(await settings()).toEqual(before);
    await expectComplete();
  });
});

describe("the two columns", () => {
  beforeEach(() => up(db));

  const insert = async (column: string, days: number | null): Promise<Setting & { id: string }> =>
    (await query<Setting & { id: string }>(`INSERT INTO ${CONFIGS} ("${column}") VALUES ($1) RETURNING *`, [days]))[0]!;
  const update = async (id: string, assignment: string): Promise<Setting> =>
    (await query<Setting>(`UPDATE ${CONFIGS} SET ${assignment} WHERE id = $1 RETURNING *`, [id]))[0]!;

  it.each(["autoRenewDays", "renewBeforeDays"])("follow a release that writes only %s", async (column) => {
    const created = await insert(column, 21);
    expect(created).toMatchObject(both(21));
    expect(await update(created.id, `"${column}" = 45`)).toMatchObject(both(45));
    expect(await update(created.id, `"autoRenew" = true`)).toMatchObject(both(45));
    expect(await update(created.id, `"${column}" = NULL`)).toMatchObject(both(null));
  });

  it("take turns: the last write wins, whichever release made it", async () => {
    const { id } = await insert("autoRenewDays", 30);
    expect(await update(id, `"renewBeforeDays" = 7`)).toMatchObject(both(7));
    expect(await update(id, `"autoRenewDays" = 60`)).toMatchObject(both(60));
    expect(await update(id, `"renewBeforeDays" = 9`)).toMatchObject(both(9));
  });

  it("still stamp updatedAt when the setting changes", async () => {
    const { id } = await insert("autoRenewDays", 30);
    const [before] = await query<{ updatedAt: Date }>(`SELECT "updatedAt" FROM ${CONFIGS} WHERE id = $1`, [id]);
    const after = (await update(id, `"renewBeforeDays" = 7`)) as Setting & { updatedAt: Date };
    expect(after.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());
  });
});

describe("an interrupted run", () => {
  // Fails the first command with this tag, as a lost connection would.
  const failOn = async (tag: string) => {
    await query(`CREATE FUNCTION interrupt() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'interrupted'; END $$`);
    await query(`CREATE EVENT TRIGGER interrupt ON ddl_command_start WHEN TAG IN ('${tag}') EXECUTE FUNCTION interrupt()`);
  };
  const recover = async () => {
    await query("DROP EVENT TRIGGER IF EXISTS interrupt");
    await query("DROP FUNCTION IF EXISTS interrupt()");
  };

  it.each(["CREATE FUNCTION", "CREATE TRIGGER", "CREATE VIEW", "DROP VIEW", "CREATE INDEX"])(
    "that stopped at %s is completed by the next",
    async (tag) => {
      await backToBase();
      const before = await settings();
      await failOn(tag);
      try {
        await expect(up(db)).rejects.toThrow("interrupted");
      } finally {
        await recover();
      }

      await up(db);

      await expectComplete();
      expect(await settings()).toEqual(before);
    },
  );

  it("that left an invalid index and a key not validated is completed by the next", async () => {
    await up(db);
    await query(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'certificates_renewbeforedays_index'::regclass`);
    await query(`UPDATE pg_constraint SET convalidated = false WHERE conname = 'certificates_renewedbycertificateid_foreign'`);

    await up(db);

    await expectComplete();
  });
});

describe("rolling back", () => {
  it("removes only the trigger and keeps what the next release saved", async () => {
    await up(db);
    const id = idOf("config", 2);
    await query(`UPDATE ${CONFIGS} SET "renewBeforeDays" = 11 WHERE id = $1`, [id]);
    const before = await schema();

    await down(db);

    const now = await schema();
    expect(now.certificates).toEqual(before.certificates);
    expect(now[CONFIGS]).toEqual({ ...before[CONFIGS], triggers: base[CONFIGS]!.triggers });
    expect(await query(`SELECT "autoRenewDays", "renewBeforeDays" FROM ${CONFIGS} WHERE id = $1`, [id])).toEqual([both(11)]);
    expect(await query("SELECT 1 FROM pg_proc WHERE proname = 'trg_sync_config_auto_renew_days'")).toEqual([]);
  });

  it("leaves nothing but the added columns, with their keys and indexes, on top of the base", async () => {
    await up(db);

    await backToBase();

    const now = await schema();
    for (const table of ["certificates", CONFIGS]) {
      expect(now[table]).toEqual(base[table]);
    }
  });

  it("lets a later run take over what the running release saved in between", async () => {
    await up(db);
    await down(db);
    await query(`UPDATE ${CONFIGS} SET "autoRenewDays" = 77 WHERE id = $1`, [idOf("config", 2)]);
    await query(`UPDATE ${CONFIGS} SET "autoRenewDays" = NULL WHERE id = $1`, [idOf("config", 4)]);
    expect(await differing()).toHaveLength(2);
    const before = await settings();

    await up(db);

    expect(await settings()).toEqual(before);
    await expectComplete();
  });

  it("can be done before any backfill ran", async () => {
    await query("DROP TABLE nightferry_backfill");

    await expect(down(db)).resolves.toBeUndefined();
  });
});

describe("withShortLock", () => {
  const holdCertificates = async (c: Client) => {
    await c.query("BEGIN");
    await c.query("LOCK TABLE certificates IN ROW EXCLUSIVE MODE");
  };
  const statement = `LOCK TABLE certificates IN ACCESS EXCLUSIVE MODE`;

  it("tries again once the table is free", async () => {
    await withClient(url, async (holder) => {
      await holdCertificates(holder);
      const pauses: number[] = [];
      const sleep = async (ms: number) => {
        pauses.push(ms);
        if (pauses.length === 2) await holder.query("COMMIT");
      };

      await withShortLock(db, [statement], { lockTimeoutMs: 20, sleep });

      expect(pauses).toEqual([100, 200]);
    });
  });

  it("gives up after the last attempt", async () => {
    await withClient(url, async (holder) => {
      await holdCertificates(holder);
      let pauses = 0;
      const sleep = async () => {
        pauses++;
      };

      await expect(withShortLock(db, [statement], { lockTimeoutMs: 20, attempts: 3, sleep })).rejects.toMatchObject({ code: "55P03" });
      expect(pauses).toBe(2);
    });
  });

  it("does not repeat a statement that failed for another reason, and undoes the ones before it", async () => {
    const sleep = () => Promise.reject(new Error("no pause expected"));

    await expect(withShortLock(db, ["CREATE TABLE half_done ()", "SELECT 1 FROM missing"], { sleep })).rejects.toMatchObject({ code: "42P01" });
    expect(await query("SELECT to_regclass('half_done') AS made")).toEqual([{ made: null }]);
  });
});

describe("connectionUrl", () => {
  const connectionOf = (connection: string): Record<string, unknown> => knex({ client: "pg", connection }).client.config.connection;

  const withPassword = new URL("postgres://app@db.example.com:6543/certs?application_name=migrate");
  withPassword.password = encodeURIComponent(`${randomUUID()}/@&=+ %`);

  it("reaches the database Knex is connected to", async () => {
    const rows = await withClient(connectionUrl(db), async (c) => (await c.query("SELECT current_database() AS name")).rows);
    expect(rows).toEqual([{ name: DATABASE }]);
  });

  it.each([
    ["a password", withPassword.href],
    ["a TLS mode", "postgres://app@db.example.com/certs?sslmode=no-verify"],
    ["a socket", "postgres:///certs?user=app&host=/var/run/postgresql"],
  ])("means the same as a URL with %s", (_, given) => {
    const wanted = connectionOf(given);
    const rebuilt = connectionOf(connectionUrl(knex({ client: "pg", connection: given })));
    for (const part of ["host", "database", "user", "password", "ssl", "application_name"]) {
      expect(rebuilt[part] || undefined).toEqual(wanted[part] || undefined);
    }
    expect(Number(rebuilt.port)).toBe(Number(wanted.port));
  });

  it.each([
    ["no database", { host: "127.0.0.1" }],
    ["TLS settings a URL cannot hold", { host: "127.0.0.1", database: "certs", ssl: { ca: "pem" } }],
    ["a function", () => ({ host: "127.0.0.1", database: "certs" })],
  ])("refuses a configuration with %s", (_, connection) => {
    expect(() => connectionUrl(knex({ client: "pg", connection }))).toThrow(TypeError);
  });
});

describe("under the writes of both releases", () => {
  it("loses no write, destroys nothing and leaves the columns equal", async () => {
    const template = templateName(certificates, 1000, JUDGE_PREFIX);
    try {
      const result = await judgeMigration({
        target: certificates,
        root: ROOT,
        sha: "worktree",
        adminUrl: adminUrl(),
        rows: 1000,
        runs: 1,
        baselineMs: 200,
        overlapMs: 300,
        prefix: JUDGE_PREFIX,
      });

      // How long a write was blocked depends on what else this machine runs, so that is left to the night's judge.
      expect(result.reasons.filter((reason) => !reason.includes("was blocked for"))).toEqual([]);
      expect(result.runs[0]!.outcome).toEqual({ status: "completed" });
    } finally {
      await dropTargetDatabase(template);
    }
  });
});

// Last, because the old column is gone afterwards.
describe("the step a person signs", () => {
  it("refuses while the columns differ", async () => {
    await up(db);
    await query(`ALTER TABLE ${CONFIGS} DISABLE TRIGGER trg_sync_config_auto_renew_days`);
    await query(`UPDATE ${CONFIGS} SET "renewBeforeDays" = 99 WHERE id = $1`, [idOf("config", 2)]);

    await expect(contract.up(db)).rejects.toThrow(/differ/);

    await query(`UPDATE ${CONFIGS} SET "autoRenewDays" = "renewBeforeDays"`);
    await query(`ALTER TABLE ${CONFIGS} ENABLE TRIGGER trg_sync_config_auto_renew_days`);
  });

  it("drops only autoRenewDays and its trigger, and can be repeated", async () => {
    const before = await query(`SELECT id, "renewBeforeDays" FROM ${CONFIGS} ORDER BY id`);

    await contract.up(db);
    await contract.up(db);

    expect(await query(`SELECT id, "renewBeforeDays" FROM ${CONFIGS} ORDER BY id`)).toEqual(before);
    const { columns, triggers } = (await schema())[CONFIGS]!;
    expect(columns).not.toHaveProperty("autoRenewDays");
    expect(triggers).toHaveLength(1);
    await query(`INSERT INTO ${CONFIGS} ("renewBeforeDays") VALUES (5)`);
  });

  it("is final: neither it nor the migration before it can be rolled back", async () => {
    await expect(contract.down()).rejects.toThrow(/final/);
    await expect(down(db)).rejects.toThrow(/only copy/);
    expect((await schema())[CONFIGS]!.columns).toHaveProperty("renewBeforeDays");
  });
});
