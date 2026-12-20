import type { Knex } from "knex";
import type { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { certificateNullUsages } from "../../target/certificate-null-usages/target.ts";
import { migrateTo } from "../../target/migrate.ts";
import { idOf } from "../../target/seeding.ts";
import { waitUntil } from "../rehearsal/support.ts";
import { IMPORTED_COLUMNS, insert, revoke, updateByFilter } from "./certificate-queries.ts";
import { sliceChecks } from "./slice-contract.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, withClient } from "./support.ts";

const PARSED = [...IMPORTED_COLUMNS, "subjectDomainComponents", "keyAlgorithm", "signatureAlgorithm"];

const queries = (db: Knex) => [
  insert(db, "certificates", [...PARSED, "caId", "caCertId", "certificateTemplateId"]),
  revoke(db),
  insert(db, "certificates", [...PARSED, "applicationId"]),
  updateByFilter(db, "certificates", ["applicationId"]),
];

describe("certificate-null-usages", () => {
  const { prepare, cleanUp, checks } = sliceChecks(certificateNullUsages, {
    rows: 1000,
    oldQueries: queries,
    newQueries: queries,
    shapes: [
      {
        name: "broken, missing and empty usages",
        sql: `SELECT count(*) FILTER (WHERE array_position("extendedKeyUsages", NULL::text) IS NOT NULL)::int AS broken,
                     count(*) FILTER (WHERE "extendedKeyUsages" = ARRAY[NULL]::text[])::int AS nothing_else,
                     count(*) FILTER (WHERE "extendedKeyUsages" IS NULL)::int AS missing,
                     count(*) FILTER (WHERE "extendedKeyUsages" = '{}')::int AS empty
              FROM certificates`,
        row: { broken: 50, nothing_else: 17, missing: 50, empty: 50 },
      },
      {
        name: "broken usages only in imported certificates",
        sql: `SELECT count(*)::int AS imported,
                     count(*) FILTER (WHERE array_position("extendedKeyUsages", NULL::text) IS NOT NULL)::int AS broken
              FROM certificates WHERE "caId" IS NULL`,
        row: { imported: 100, broken: 50 },
      },
    ],
    nonsense: {
      "usages that still have an empty element": `UPDATE certificates SET "extendedKeyUsages" = ARRAY['serverAuth', NULL] WHERE "commonName" = 'api-4.example.com'`,
      "usages that were thrown away with the empty element": `UPDATE certificates SET "extendedKeyUsages" = '{}' WHERE "commonName" = 'api-44.example.com'`,
      "an empty list that became missing": `UPDATE certificates SET "extendedKeyUsages" = NULL WHERE "extendedKeyUsages" = '{}'`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});

describe("certificate-null-usages while the app writes", () => {
  const DATABASE = `${PREFIX}certificate_null_usages_locks`;
  const APPLICATION = idOf("application", 1);
  // Three batches of certificates, the last one smaller.
  const ROWS = 2500;
  const FULL_BATCHES = 2000;
  const { migrations, before, seed } = certificateNullUsages;
  let url: string;

  beforeEach(async () => {
    url = await freshDatabase(DATABASE);
    await migrateTo(url, migrations, before);
    await seed(url, ROWS);
  });
  afterAll(() => dropTargetDatabase(DATABASE));

  const migrate = () => migrateTo(url, migrations, "latest");

  /** The broken certificates in the order of their ids, each with its place among all certificates. */
  const broken = (client: Client) =>
    client
      .query<{ id: string; place: number }>(
        `SELECT id, place FROM (SELECT id, "extendedKeyUsages", row_number() OVER (ORDER BY id)::int AS place FROM certificates) AS placed
         WHERE array_position("extendedKeyUsages", NULL::text) IS NOT NULL ORDER BY id`,
      )
      .then(({ rows }) => rows);

  const assign = (client: Client, id: string) =>
    client.query(`UPDATE certificates SET "applicationId" = $1 WHERE id = $2`, [APPLICATION, id]);

  /** Runs `use` while an open transaction of the app has written to a certificate, then commits that write. */
  const whileWriting = (id: string, use: () => Promise<void>) =>
    withClient(url, async (app) => {
      await app.query("BEGIN");
      await assign(app, id);
      await use();
      await app.query("COMMIT");
    });

  it("commits batch by batch, and waits for a write without blocking the others", () =>
    withClient(url, async (client) => {
      const last = (await broken(client)).filter(({ place }) => place > FULL_BATCHES).map(({ id }) => id);
      const held = last.at(-1)!;
      let migration = Promise.resolve();
      await whileWriting(held, async () => {
        migration = migrate();
        // A migration that fails early must fail the test, not go unhandled.
        await Promise.race([
          migration.then(() => expect.unreachable("the migration did not wait for the write")),
          waitUntil("the first batches", async () => (await broken(client)).length === last.length),
        ]);
        await client.query("SET lock_timeout = '1s'");
        for (const id of last.slice(0, -1)) expect((await assign(client, id)).rowCount).toBe(1);
      });
      await migration;

      expect(await broken(client)).toEqual([]);
      const { rows } = await client.query(`SELECT count(*)::int AS n FROM certificates WHERE "applicationId" = $1`, [APPLICATION]);
      expect(rows).toEqual([{ n: last.length }]);
    }));

  it("gives up on a certificate that stays locked, keeps the finished batches and can run again", () =>
    withClient(url, async (client) => {
      const last = (await broken(client)).filter(({ place }) => place > FULL_BATCHES);
      await whileWriting(last[0]!.id, async () => {
        await expect(migrate()).rejects.toMatchObject({ code: "55P03" });
      });
      expect(await broken(client)).toEqual(last);

      await migrate();
      expect(await broken(client)).toEqual([]);
    }));

  it("does not hide an error that is not about a lock", () =>
    withClient(url, async (client) => {
      await client.query(
        `ALTER TABLE certificates ADD CONSTRAINT refuse_usages CHECK ("extendedKeyUsages" <> ARRAY['serverAuth']::text[]) NOT VALID`,
      );
      await expect(migrate()).rejects.toMatchObject({ code: "23514" });
    }));

  it("does nothing without the column", () =>
    withClient(url, async (client) => {
      await client.query(`ALTER TABLE certificates DROP COLUMN "extendedKeyUsages"`);
      await expect(migrate()).resolves.toBeUndefined();
    }));
});
