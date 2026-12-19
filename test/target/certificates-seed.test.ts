import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateTo } from "../../target/certificates/migrate.ts";
import { seed } from "../../target/certificates/seed.ts";
import { CERT_MIGRATIONS, dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_cert_seed";
const LARGE = "nf_test_cert_seed_large";
let url: string;

beforeAll(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, CERT_MIGRATIONS.base);
});

afterAll(async () => {
  await dropTargetDatabase(LARGE);
  await dropTargetDatabase(DATABASE);
});

const counts = (target: string, sql: string) =>
  withClient(target, async (c) => (await c.query<Record<string, number>>(sql)).rows[0]);

describe("seed", () => {
  it("fills 1,000 certificates across 50 projects and 20 authorities", async () => {
    await seed(url, 1000);

    const row = await counts(
      url,
      `SELECT count(*)::int AS total,
              count(DISTINCT "projectId")::int AS projects,
              count(DISTINCT "caId")::int AS authorities,
              count(DISTINCT "serialNumber")::int AS serials,
              count(*) FILTER (WHERE "notAfter" < now())::int AS expired,
              count(*) FILTER (WHERE status = 'expired')::int AS marked_expired,
              count(*) FILTER (WHERE "revokedAt" IS NOT NULL)::int AS revoked,
              count(*) FILTER (WHERE status = 'revoked')::int AS marked_revoked,
              count(*) FILTER (WHERE "profileId" IS NULL OR "caCertId" IS NULL)::int AS unlinked,
              count(*) FILTER (WHERE "notBefore" >= "notAfter")::int AS backwards
       FROM certificates`,
    );

    expect(row).toEqual({
      total: 1000,
      projects: 50,
      authorities: 20,
      serials: 1000,
      expired: 100,
      marked_expired: 100,
      revoked: 20,
      marked_revoked: 20,
      unlinked: 0,
      backwards: 0,
    });
  });

  it("gives certificates realistic names and serial numbers", async () => {
    const { rows } = await withClient(url, (c) =>
      c.query<{ commonName: string; serialNumber: string }>(
        `SELECT "commonName", "serialNumber" FROM certificates ORDER BY "commonName" LIMIT 5`,
      ),
    );

    for (const row of rows) {
      expect(row.commonName).toMatch(/^(api|web|db|auth|mail|vpn)-\d+\.(example\.com|corp\.internal|acme\.io)$/);
      expect(row.serialNumber).toMatch(/^[0-9A-F]{32}$/);
    }
  });

  it("adds 100 API enrollment configs, half with autoRenew and a number of days, each with its profile", async () => {
    const row = await counts(
      url,
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE "autoRenew")::int AS renewing,
              count(*) FILTER (WHERE "autoRenew" AND "autoRenewDays" IS NOT NULL)::int AS with_days,
              count(*) FILTER (WHERE NOT "autoRenew" AND "autoRenewDays" IS NOT NULL)::int AS stray_days,
              (SELECT count(*)::int FROM pki_certificate_profiles p
                 JOIN pki_api_enrollment_configs c ON c.id = p."apiConfigId") AS profiles,
              (SELECT count(*)::int FROM pki_certificate_profiles) AS all_profiles
       FROM pki_api_enrollment_configs`,
    );

    expect(row).toEqual({
      total: 100,
      renewing: 50,
      with_days: 50,
      stray_days: 0,
      profiles: 100,
      all_profiles: 100,
    });
  });

  it("analyzes what it filled", async () => {
    const row = await counts(
      url,
      "SELECT reltuples::int AS analyzed FROM pg_class WHERE relname = 'certificates'",
    );

    expect(row).toEqual({ analyzed: 1000 });
  });

  it("leaves nothing behind when it fails", async () => {
    await expect(seed(url, 1000)).rejects.toMatchObject({ code: "23505" });

    const row = await counts(url, "SELECT count(*)::int AS total FROM certificates");
    expect(row).toEqual({ total: 1000 });
  });

  it("makes max(100, rows / 100) configs", async () => {
    const large = await freshDatabase(LARGE);
    await migrateTo(large, CERT_MIGRATIONS.base);
    await seed(large, 20_000);

    const row = await counts(
      large,
      `SELECT (SELECT count(*)::int FROM certificates) AS certificates,
              (SELECT count(*)::int FROM pki_api_enrollment_configs) AS configs`,
    );
    expect(row).toEqual({ certificates: 20_000, configs: 200 });
  });

  it.each([-1, 1.5, Number.NaN])("rejects %s rows", async (rows) => {
    await expect(seed(url, rows)).rejects.toThrow(RangeError);
  });
});
