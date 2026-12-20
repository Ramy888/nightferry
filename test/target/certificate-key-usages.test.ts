import type { Knex } from "knex";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { certificateKeyUsages } from "../../target/certificate-key-usages/target.ts";
import { migrateTo } from "../../target/migrate.ts";
import { waitUntilBlocked } from "../rehearsal/support.ts";
import { EARLY_COLUMNS, insert, revoke, updateById } from "./certificate-queries.ts";
import { sliceChecks } from "./slice-contract.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, rollBackTo, withClient } from "./support.ts";

const TEMPLATE = ["caId", "pkiCollectionId", "commonName", "subjectAlternativeName", "name", "ttl"];
const ISSUED = [...EARLY_COLUMNS, "caId", "caCertId", "certificateTemplateId"];

const queries = (db: Knex, templateUsages: string[], certificateUsages: string[]) => [
  insert(db, "certificate_templates", [...TEMPLATE, ...templateUsages]),
  updateById(db, "certificate_templates", [...TEMPLATE, ...templateUsages]),
  insert(db, "certificates", [...ISSUED, ...certificateUsages]),
  revoke(db),
];

describe("certificate-key-usages", () => {
  const { prepare, cleanUp, checks } = sliceChecks(certificateKeyUsages, {
    rows: 1000,
    oldQueries: (db) => queries(db, [], []),
    newQueries: (db) => queries(db, ["keyUsages"], ["keyUsages", "extendedKeyUsages"]),
    shapes: [
      {
        name: "certificates with and without a template, which is one of their authority",
        sql: `SELECT count(*)::int AS certificates, count(template.id)::int AS with_template, count(DISTINCT template.id)::int AS templates,
                     count(*) FILTER (WHERE template."caId" <> c."caId")::int AS of_another_authority
              FROM certificates c LEFT JOIN certificate_templates template ON template.id = c."certificateTemplateId"`,
        row: { certificates: 1000, with_template: 750, templates: 150, of_another_authority: 0 },
      },
      {
        name: "templates with and without a collection",
        sql: `SELECT count(*)::int AS templates, count("pkiCollectionId")::int AS in_a_collection FROM certificate_templates`,
        row: { templates: 200, in_a_collection: 66 },
      },
    ],
    nonsense: {
      "certificates without key usages": `UPDATE certificates SET "keyUsages" = '{}'`,
      "one certificate that was passed over": `UPDATE certificates SET "extendedKeyUsages" = NULL WHERE "commonName" = 'api-1000.example.com'`,
      "templates with invented extended key usages": `UPDATE certificate_templates SET "extendedKeyUsages" = ARRAY['serverAuth']`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});

describe("the rewritten certificate-key-usages migration", () => {
  const DATABASE = `${PREFIX}certificate_key_usages_live`;
  const { migrations, before, oldWriters, newWriters, seed } = certificateKeyUsages;
  const DEFAULTS = { keyUsages: ["digitalSignature", "keyEncipherment"], extendedKeyUsages: [] };
  let url: string;

  beforeAll(async () => {
    url = await freshDatabase(DATABASE);
    await migrateTo(url, migrations, before);
    await seed(url, 2500);
  });
  afterAll(() => dropTargetDatabase(DATABASE));

  const query = async (sql: string): Promise<Record<string, unknown>[]> => (await withClient(url, (client) => client.query(sql))).rows;

  const send = async (client: Client, writers: WriteStatement[], name: string, n: number) => {
    const { sql, params } = writers.find((writer) => writer.name === name)!;
    return (await client.query(sql, params!(n))).rows[0];
  };

  const emptyRows = (table: string) =>
    query(`SELECT count(*)::int AS n FROM ${table} WHERE "keyUsages" IS NULL OR "extendedKeyUsages" IS NULL`);

  const usageColumns = (table: string) =>
    query(`SELECT column_name, column_default, is_nullable FROM information_schema.columns
           WHERE table_name = '${table}' AND column_name IN ('keyUsages', 'extendedKeyUsages') ORDER BY column_name`);

  /** Runs the migration while `refuse` stops it with an error, which is taken away afterwards. */
  const migrateRefused = async (refuse: string) => {
    await query(refuse);
    await expect(migrateTo(url, migrations, "latest")).rejects.toThrow("refused");
    await query("DROP FUNCTION refuse() CASCADE");
  };

  it("gives the rows from before their usages with the columns, without writing a row", async () => {
    const tables = ["certificate_templates", "certificates"];
    const versions = (table: string) => query(`SELECT id, ctid::text, xmin::text, "updatedAt" FROM ${table} ORDER BY id`);
    const before = await Promise.all(tables.map(versions));

    // Stopped before its triggers, so that nothing but the new columns can have filled the rows.
    await migrateRefused(`
      CREATE FUNCTION refuse() RETURNS event_trigger AS $$ BEGIN RAISE EXCEPTION 'refused'; END; $$ LANGUAGE plpgsql;
      CREATE EVENT TRIGGER refuse_triggers ON ddl_command_end WHEN TAG IN ('CREATE TRIGGER') EXECUTE FUNCTION refuse()`);
    expect(await Promise.all(tables.map(versions))).toEqual(before);
    for (const table of tables) {
      expect(await query(`SELECT DISTINCT "keyUsages", "extendedKeyUsages" FROM ${table}`), table).toEqual([DEFAULTS]);
    }
  });

  it("fills what was written before its triggers, and goes on from where it was stopped when it is run again", async () => {
    // Without the triggers a release can leave both columns empty, or store one and not the other.
    await query(`UPDATE certificates SET "keyUsages" = NULL, "extendedKeyUsages" = NULL`);
    await query(`UPDATE certificate_templates SET "keyUsages" = '{cRLSign}', "extendedKeyUsages" = NULL WHERE name = 'web-1'`);
    expect(await emptyRows("certificates")).toEqual([{ n: 2500 }]);

    await migrateRefused(`
      CREATE FUNCTION refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused'; END; $$ LANGUAGE plpgsql;
      CREATE TRIGGER refuse_last BEFORE UPDATE ON certificates
        FOR EACH ROW WHEN (OLD."commonName" = 'api-2500.example.com') EXECUTE FUNCTION refuse()`);
    const filled = `SELECT id, xmin::text FROM certificates WHERE "keyUsages" IS NOT NULL ORDER BY id`;
    const before = await query(filled);
    expect(before.length).toBeGreaterThan(0);
    expect(before.length).toBeLessThan(2500);

    await migrateTo(url, migrations, "latest");
    expect(await emptyRows("certificates")).toEqual([{ n: 0 }]);
    expect(await query(filled)).toEqual(expect.arrayContaining(before));
    expect(await query(`SELECT name, "extendedKeyUsages" FROM certificate_templates WHERE "keyUsages" = '{cRLSign}'`)).toEqual([
      { name: "web-1", extendedKeyUsages: [] },
    ]);
  });

  it("fills at most 1000 rows in one transaction", async () => {
    const batches = await query("SELECT count(*)::int AS n FROM certificates GROUP BY xmin::text");
    expect(batches.length).toBeGreaterThan(2);
    expect(Math.max(...batches.map(({ n }) => Number(n)))).toBeLessThanOrEqual(1000);
  });

  it("adds the columns nullable and without a default, as upstream does", async () => {
    for (const table of ["certificate_templates", "certificates"]) {
      expect(await usageColumns(table), table).toEqual([
        { column_name: "extendedKeyUsages", column_default: null, is_nullable: "YES" },
        { column_name: "keyUsages", column_default: null, is_nullable: "YES" },
      ]);
    }
  });

  it("fills what a release does not store, and keeps what it does", () =>
    withClient(url, async (client) => {
      for (const name of ["create-template", "update-template", "issue-certificate", "revoke-certificate"]) {
        expect(await send(client, oldWriters, name, 9), name).toMatchObject(name === "revoke-certificate" ? { status: "revoked" } : DEFAULTS);
      }
      expect(await send(client, newWriters, "create-template", 10)).toMatchObject(DEFAULTS);
      expect(await send(client, newWriters, "issue-certificate", 10)).toMatchObject({ ...DEFAULTS, extendedKeyUsages: ["serverAuth"] });
    }));

  it("rolls back to a schema that the running release can write to", async () => {
    await rollBackTo(url, migrations, before);
    expect(await query(`SELECT table_name FROM information_schema.columns WHERE column_name IN ('keyUsages', 'extendedKeyUsages')`)).toEqual([]);
    expect(await query("SELECT proname FROM pg_proc WHERE proname = 'fill_certificate_key_usages'")).toEqual([]);
    const issued = await withClient(url, (client) => send(client, oldWriters, "issue-certificate", 11));
    expect(issued).toMatchObject({ commonName: "issued-11.example.com" });
  });

  it("lets writes through while a long transaction keeps it from its lock", async () => {
    let finished = false;
    const migration = await withClient(url, async (holder) => {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE certificates IN ROW EXCLUSIVE MODE");
      const running = migrateTo(url, migrations, "latest").finally(() => {
        finished = true;
      });
      // Awaited only after the lock is released, so a failure before that must not count as unhandled.
      running.catch(() => undefined);
      await waitUntilBlocked(url, 10);
      await withClient(url, async (client) => {
        await client.query("SET statement_timeout = '2s'");
        await send(client, oldWriters, "issue-certificate", 12);
      });
      expect(finished).toBe(false);
      await holder.query("COMMIT");
      return { running };
    });
    await migration.running;
    expect(await emptyRows("certificates")).toEqual([{ n: 0 }]);
  });
});
