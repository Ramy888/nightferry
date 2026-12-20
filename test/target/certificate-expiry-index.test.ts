import type { Knex } from "knex";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { certificateExpiryIndex } from "../../target/certificate-expiry-index/target.ts";
import { migrateTo } from "../../target/migrate.ts";
import { waitUntil } from "../rehearsal/support.ts";
import { IMPORTED_COLUMNS, insert, revoke } from "./certificate-queries.ts";
import { sliceChecks } from "./slice-contract.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, rollBackTo, withClient } from "./support.ts";

const queries = (db: Knex) => [insert(db, "certificates", IMPORTED_COLUMNS), revoke(db)];

describe("certificate-expiry-index", () => {
  const { prepare, cleanUp, checks } = sliceChecks(certificateExpiryIndex, {
    rows: 1000,
    oldQueries: queries,
    newQueries: queries,
    shapes: [
      {
        name: "certificates that have expired and certificates that have not",
        sql: `SELECT count(*)::int AS certificates, count(*) FILTER (WHERE "notAfter" < now())::int AS expired FROM certificates`,
        row: { certificates: 1000, expired: 206 },
      },
    ],
    nonsense: {
      "an index whose build failed": `UPDATE pg_index SET indisvalid = false WHERE indrelid = 'certificates'::regclass AND NOT indisprimary`,
      "expired certificates that were cleaned up": `DELETE FROM certificates WHERE "notAfter" < now()`,
      "settings that nobody chose": `INSERT INTO certificate_cleanup_configs ("projectId") SELECT id FROM projects`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});

describe("certificate-expiry-index on a database in use", () => {
  const database = `${PREFIX}expiry_index_in_use`;
  const { migrations, before, oldWriters, seed } = certificateExpiryIndex;
  let url: string;

  const migrate = () => migrateTo(url, migrations, "latest");
  const rowsOf = async (sql: string) => (await withClient(url, (client) => client.query(sql))).rows;
  const indexes = () =>
    rowsOf(`SELECT indisvalid AS valid, pg_get_indexdef(indexrelid) AS definition FROM pg_index
            WHERE indexrelid = to_regclass('idx_certificates_not_after')`);
  const settings = () =>
    rowsOf(`SELECT tgname AS trigger FROM pg_trigger
            WHERE tgrelid = to_regclass('certificate_cleanup_configs') AND NOT tgisinternal`);

  const BUILT = [
    { valid: true, definition: 'CREATE INDEX idx_certificates_not_after ON public.certificates USING btree ("notAfter")' },
  ];
  const CREATED = [{ trigger: "certificate_cleanup_configs_updatedAt" }];

  beforeEach(async () => {
    url = await freshDatabase(database);
    await migrateTo(url, migrations, before);
    await seed(url, 1000);
  });
  afterAll(() => dropTargetDatabase(database));

  it("lets the release write while the index is being built", () =>
    withClient(url, async (open) => {
      await open.query("BEGIN");
      await open.query(`UPDATE certificates SET "updatedAt" = now() WHERE "serialNumber" = md5('serial-900')`);
      // Settled here, so a failure is reported below and not as an unhandled rejection.
      const migrated = Promise.allSettled([migrate()]);
      try {
        await waitUntil("the index build to start", async () => {
          const building = await rowsOf(
            "SELECT 1 FROM pg_stat_progress_create_index WHERE relid = 'certificates'::regclass AND datname = current_database()",
          );
          return building.length === 1;
        });
        await withClient(url, async (writer) => {
          await writer.query("SET lock_timeout = '200ms'");
          for (const { name, sql, params } of oldWriters) {
            expect((await writer.query(sql, params?.(1))).rowCount, name).toBe(1);
          }
        });
        expect(await indexes()).toEqual([{ ...BUILT[0], valid: false }]);
      } finally {
        await open.query("COMMIT");
        await migrated;
      }
      expect(await migrated).toEqual([{ status: "fulfilled", value: undefined }]);
      expect(await indexes()).toEqual(BUILT);
    }));

  it("rebuilds an index that an interrupted build left invalid", async () => {
    // Seeded certificates share expiry dates, so a unique build fails and leaves its index behind.
    await expect(
      rowsOf(`CREATE UNIQUE INDEX CONCURRENTLY idx_certificates_not_after ON certificates ("notAfter")`),
    ).rejects.toMatchObject({ code: "23505" });
    expect(await indexes()).toMatchObject([{ valid: false }]);

    await migrate();
    expect(await indexes()).toEqual(BUILT);
    expect(await settings()).toEqual(CREATED);
  });

  it("gives up on a locked projects table, leaves nothing behind and can be run again", async () => {
    await withClient(url, async (holder) => {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE projects IN ROW EXCLUSIVE MODE");
      await expect(migrate()).rejects.toMatchObject({ code: "55P03" });
      await holder.query("ROLLBACK");
    });
    expect(await rowsOf("SELECT to_regclass('certificate_cleanup_configs') AS found")).toEqual([{ found: null }]);

    await migrate();
    expect(await settings()).toEqual(CREATED);
    expect(await indexes()).toEqual(BUILT);
  });

  it("finishes a roll-back that stopped before the index was dropped", async () => {
    await migrate();
    await rowsOf("DROP TABLE certificate_cleanup_configs");
    await rollBackTo(url, migrations, before);
    expect(await indexes()).toEqual([]);
  });
});
