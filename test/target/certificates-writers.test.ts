import { knex } from "knex";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { idOf } from "../../target/certificates/ids.ts";
import { migrateTo } from "../../target/certificates/migrate.ts";
import { seed } from "../../target/certificates/seed.ts";
import { apiEnrollmentConfigDALFactory } from "../../target/certificates/src/api-enrollment-config-dal.ts";
import { certificateDALFactory } from "../../target/certificates/src/certificate-dal.ts";
import { dbClient } from "../../target/certificates/src/support.ts";
import { certificateWriters } from "../../target/certificates/writers.ts";
import {
  CERT_MIGRATIONS,
  CERT_OUTCOME_AFTER_AUTO_RENEWAL,
  dropTargetDatabase,
  freshDatabase,
  withClient,
} from "./support.ts";

const DATABASE = "nf_test_cert_writers";
let url: string;

beforeAll(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, CERT_MIGRATIONS.base);
  await seed(url, 1000);
});

afterAll(() => dropTargetDatabase(DATABASE));

const writer = (name: string) => {
  const found = certificateWriters.find((w) => w.name === name);
  if (!found) throw new Error(`no writer ${name}`);
  return found;
};

// Runs each writer once on its own connection and returns the rows it touched, or the SQLSTATE it failed with.
const runOnce = (attempt: number) =>
  withClient(url, async (c) => {
    const outcome: Record<string, number | string> = {};
    for (const { name, sql, params } of certificateWriters) {
      try {
        // eslint-disable-next-line no-await-in-loop -- one writer after another
        outcome[name] = (await c.query(sql, params?.(attempt))).rowCount ?? 0;
      } catch (error) {
        outcome[name] = (error as { code: string }).code;
      }
    }
    return outcome;
  });

describe("certificate writers", () => {
  it("has the issue, the revoke and the two config writes", () => {
    expect(certificateWriters.map((w) => w.name)).toEqual([
      "issue-certificate",
      "revoke-certificate",
      "create-api-config",
      "update-api-config",
    ]);
  });

  it("all succeed before the upstream migration, each touching one row", async () => {
    const before = await withClient(url, async (c) => {
      const { rows } = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM certificates");
      return rows[0]!.n;
    });

    expect(await runOnce(1)).toEqual({
      "issue-certificate": 1,
      "revoke-certificate": 1,
      "create-api-config": 1,
      "update-api-config": 1,
    });
    expect(await runOnce(2)).toMatchObject({ "issue-certificate": 1 });

    const after = await withClient(url, async (c) => {
      const { rows } = await c.query<{ n: number; issued: number }>(
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE "serialNumber" ~ '^[0-9a-f]{32}$')::int AS issued
         FROM certificates`,
      );
      return rows[0]!;
    });
    expect(after.n).toBe(before + 2);
    expect(after.issued).toBe(2);
  });

  it("issues a certificate that names a seeded authority, template and project", async () => {
    const { rows } = await withClient(url, (c) =>
      c.query<{ caId: string; projectId: string; certificateTemplateId: string; keyUsages: string[] }>(
        `SELECT "caId", "projectId", "certificateTemplateId", "keyUsages" FROM certificates
         WHERE "serialNumber" ~ '^[0-9a-f]{32}$' ORDER BY "createdAt" LIMIT 1`,
      ),
    );

    expect(rows[0]).toMatchObject({
      caId: idOf("authority", 2),
      projectId: idOf("project", 2),
      certificateTemplateId: idOf("template", 1),
      keyUsages: ["digitalSignature", "keyEncipherment"],
    });
  });

  it("revokes a seeded certificate", async () => {
    const { rows } = await withClient(url, (c) =>
      c.query<{ status: string; revokedAt: Date | null }>(
        `SELECT status, "revokedAt" FROM certificates WHERE id = $1`,
        [idOf("certificate", 2)],
      ),
    );

    expect(rows[0]?.status).toBe("revoked");
    expect(rows[0]?.revokedAt).toBeInstanceOf(Date);
  });

  it("send the SQL Knex generates from the DAL", async () => {
    const db = knex({ client: "pg", connection: url });
    const sent: string[] = [];
    db.on("query", (query: { sql: string }) => sent.push(query.sql));
    try {
      const certificates = certificateDALFactory(dbClient(db));
      const configs = apiEnrollmentConfigDALFactory(dbClient(db));
      const issued = writer("issue-certificate").params!(7);
      const revoked = writer("revoke-certificate").params!(7);

      await certificates.create({
        altNames: issued[0] as string,
        caCertId: issued[1] as string,
        caId: issued[2] as string,
        certificateTemplateId: issued[3] as string,
        commonName: issued[4] as string,
        extendedKeyUsages: issued[5] as string[],
        friendlyName: issued[6] as string,
        keyUsages: issued[7] as string[],
        notAfter: issued[8] as Date,
        notBefore: issued[9] as Date,
        projectId: issued[10] as string,
        serialNumber: "dal-check",
        status: "active",
      });
      await certificates.update(
        { id: revoked[3] as string },
        { status: "revoked", revokedAt: new Date(), revocationReason: 0 },
      );
      const created = await configs.create({ autoRenew: true, autoRenewDays: 30 });
      await configs.updateById(created!.id, { autoRenew: true, autoRenewDays: 30 });

      expect(sent).toEqual(certificateWriters.map((w) => w.sql));
    } finally {
      await db.destroy();
    }
  });

  it("after the upstream migration the issue and the revoke succeed; both config writes fail with 42703", async () => {
    await migrateTo(url, CERT_MIGRATIONS.autoRenewal);

    const outcome = await runOnce(3);

    const sqlstates = Object.fromEntries(
      Object.entries(outcome).map(([name, result]) => [name, typeof result === "string" ? result : null]),
    );
    expect(sqlstates).toEqual(CERT_OUTCOME_AFTER_AUTO_RENEWAL);
    expect(outcome["issue-certificate"]).toBe(1);
    expect(outcome["revoke-certificate"]).toBe(1);
  });
});
