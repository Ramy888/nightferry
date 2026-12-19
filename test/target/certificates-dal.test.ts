import { knex, type Knex } from "knex";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { idOf } from "../../target/certificates/ids.ts";
import { migrateTo } from "../../target/certificates/migrate.ts";
import { seed } from "../../target/certificates/seed.ts";
import { apiEnrollmentConfigDALFactory } from "../../target/certificates/src/api-enrollment-config-dal.ts";
import { certificateDALFactory } from "../../target/certificates/src/certificate-dal.ts";
import { certificateProfileDALFactory } from "../../target/certificates/src/certificate-profile-dal.ts";
import { apiConfigSchema } from "../../target/certificates/src/certificate-profile-schemas.ts";
import {
  createApiConfig,
  updateApiConfig,
} from "../../target/certificates/src/certificate-profile-service.ts";
import { DatabaseError, dbClient } from "../../target/certificates/src/support.ts";
import { CERT_MIGRATIONS, dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_cert_dal";
let db: Knex;
let url: string;

const certificates = () => certificateDALFactory(dbClient(db));
const configs = () => apiEnrollmentConfigDALFactory(dbClient(db));
const profiles = () => certificateProfileDALFactory(dbClient(db));

beforeAll(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, CERT_MIGRATIONS.base);
  await seed(url, 200);
  db = knex({ client: "pg", connection: url });
});

afterAll(async () => {
  await db.destroy();
  await dropTargetDatabase(DATABASE);
});

// The certificate DAL is tested on the base, which the app still meets before the migration. What reads or writes
// "renewBeforeDays" needs the migration first.
const migrated = () => migrateTo(url, "latest");

const DAY_MS = 24 * 60 * 60 * 1000;

const newCertificate = (serialNumber: string, extra: Record<string, unknown> = {}) => ({
  status: "active",
  serialNumber,
  friendlyName: serialNumber,
  commonName: `${serialNumber}.example.com`,
  notBefore: new Date(Date.now() - DAY_MS),
  notAfter: new Date(Date.now() + 30 * DAY_MS),
  projectId: idOf("project", 1),
  ...extra,
});

describe("certificate DAL", () => {
  it("creates, finds, and updates a certificate through ormify", async () => {
    const dal = certificates();
    const created = await dal.create(newCertificate("orm-1", { altNames: "a.example.com", keyUsages: ["x"] }));
    expect(created).toMatchObject({
      serialNumber: "orm-1",
      status: "active",
      altNames: "a.example.com",
      keyUsages: ["x"],
    });
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);

    expect((await dal.findById(created.id)).serialNumber).toBe("orm-1");
    expect((await dal.findOne({ serialNumber: "orm-1" })).id).toBe(created.id);

    const revokedAt = new Date();
    const [updated] = await dal.update({ id: created.id }, { status: "revoked", revokedAt, revocationReason: 1 });
    expect(updated).toMatchObject({ status: "revoked", revocationReason: 1 });
    expect(updated!.revokedAt).toEqual(revokedAt);
    expect(updated!.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime());
  });

  it("updates through $in, $notNull and $search filters", async () => {
    const [row] = await certificates().update(
      { $in: { serialNumber: ["orm-1", "missing"] }, $notNull: ["revokedAt"], $search: { friendlyName: "ORM-%" } },
      { revocationReason: 2 },
    );

    expect(row).toMatchObject({ serialNumber: "orm-1", revocationReason: 2 });
  });

  it("increments and decrements through update", async () => {
    const dal = certificates();
    const { id } = await dal.findOne({ serialNumber: "orm-1" });
    const [up] = await dal.update({ id }, { $incr: { revocationReason: 3 } });
    expect(up!.revocationReason).toBe(5);
    const [down] = await dal.update({ id }, { $decr: { revocationReason: 5 } });
    expect(down!.revocationReason).toBe(0);
  });

  it("finds the active certificates of a subscriber, the latest first", async () => {
    const subscriber = idOf("template", 99);
    await db("pki_subscribers").insert({ id: subscriber });
    const dal = certificates();
    await dal.create(
      newCertificate("sub-old", { pkiSubscriberId: subscriber, notBefore: new Date(Date.now() - 5 * DAY_MS) }),
    );
    await dal.create(newCertificate("sub-new", { pkiSubscriberId: subscriber }));
    await dal.create(newCertificate("sub-revoked", { pkiSubscriberId: subscriber, status: "revoked" }));
    await dal.create(
      newCertificate("sub-expired", { pkiSubscriberId: subscriber, notAfter: new Date(Date.now() - 3 * DAY_MS) }),
    );

    const latest = await dal.findLatestActiveCertForSubscriber({ subscriberId: subscriber });
    const all = await dal.findAllActiveCertsForSubscriber({ subscriberId: subscriber });

    expect(latest?.serialNumber).toBe("sub-new");
    expect(all.map((c) => c.serialNumber)).toEqual(["sub-new", "sub-old"]);
    expect(await dal.countCertificatesForPkiSubscriber(subscriber)).toBe(4);
    expect(await dal.countCertificatesForPkiSubscriber(idOf("template", 98))).toBe(0);
  });

  it("counts the certificates of a project through its authorities", async () => {
    const dal = certificates();
    const projectId = idOf("project", 1);
    const { rows } = await withClient(url, (c) =>
      c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM certificates c JOIN certificate_authorities a ON a.id = c."caId"
         WHERE a."projectId" = $1`,
        [projectId],
      ),
    );

    const total = await dal.countCertificatesInProject({ projectId });

    expect(total).toBe(rows[0]!.n);
    expect(total).toBeGreaterThan(0);
    const { commonName, friendlyName } = (await db("certificates").where({ caId: idOf("authority", 1) }).first())!;
    expect(await dal.countCertificatesInProject({ projectId, commonName })).toBe(1);
    expect(await dal.countCertificatesInProject({ projectId, friendlyName })).toBe(1);
    expect(await dal.countCertificatesInProject({ projectId, commonName: "none" })).toBe(0);
  });

  it("finds the synced certificates that expired yesterday", async () => {
    const subscriber = idOf("template", 97);
    await db("pki_subscribers").insert({ id: subscriber });
    const yesterdayNoon = new Date();
    yesterdayNoon.setDate(yesterdayNoon.getDate() - 1);
    yesterdayNoon.setHours(12, 0, 0, 0);
    const dal = certificates();
    await dal.create(newCertificate("exp-synced", { pkiSubscriberId: subscriber, notAfter: yesterdayNoon }));
    await dal.create(newCertificate("exp-unsynced", { notAfter: yesterdayNoon }));

    const found = await dal.findExpiredSyncedCertificates();

    expect(found.map((c) => c.serialNumber)).toEqual(["exp-synced"]);
  });

  it("wraps a database failure in a DatabaseError naming the operation", async () => {
    const dal = certificates();
    const error = await dal.findById("not-a-uuid").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DatabaseError);
    expect(error).toMatchObject({ operation: "Find by id" });
    await expect(dal.countCertificatesForPkiSubscriber("not-a-uuid")).rejects.toThrow(DatabaseError);
    await expect(dal.findLatestActiveCertForSubscriber({ subscriberId: "x" })).rejects.toThrow(DatabaseError);
    await expect(dal.findAllActiveCertsForSubscriber({ subscriberId: "x" })).rejects.toThrow(DatabaseError);
    await expect(dal.create(newCertificate("bad", { caId: "x" }))).rejects.toThrow(DatabaseError);
    await expect(dal.update({ id: "x" }, { status: "a" })).rejects.toThrow(DatabaseError);
    await expect(dal.findOne({ id: "x" })).rejects.toThrow(DatabaseError);
  });

  it("runs a callback in a transaction that rolls back on failure", async () => {
    const dal = certificates();
    await expect(
      dal.transaction(async (tx) => {
        await dal.create(newCertificate("tx-1"), tx);
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");

    expect(await db("certificates").where({ serialNumber: "tx-1" })).toHaveLength(0);
    const kept = await dal.transaction(async (tx) => (await dal.create(newCertificate("tx-2"), tx)).serialNumber);
    expect(kept).toBe("tx-2");
    expect(await db("certificates").where({ serialNumber: "tx-2" })).toHaveLength(1);
  });
});

describe("certificate DAL after the migration", () => {
  beforeAll(migrated);

  it("creates, finds and updates a certificate with its renewal columns", async () => {
    const dal = certificates();
    const first = await dal.create(newCertificate("renew-1", { keyAlgorithm: "RSA_2048", renewBeforeDays: 7 }));
    const second = await dal.create(newCertificate("renew-2", { renewedFromCertificateId: first.id }));

    await dal.update({ id: first.id }, { renewedByCertificateId: second.id });

    expect(await dal.findById(first.id)).toMatchObject({
      keyAlgorithm: "RSA_2048",
      renewBeforeDays: 7,
      renewedByCertificateId: second.id,
    });
    expect(second).toMatchObject({ renewedFromCertificateId: first.id, renewBeforeDays: null });
  });
});

describe("API enrollment config DAL", () => {
  beforeAll(migrated);

  it("creates, reads, updates and deletes a config", async () => {
    const dal = configs();
    const created = await dal.create({ autoRenew: true, renewBeforeDays: 21 });
    expect(created).toMatchObject({ autoRenew: true, renewBeforeDays: 21 });

    expect(await dal.findById(created!.id)).toMatchObject({ renewBeforeDays: 21 });
    const updated = await dal.updateById(created!.id, { autoRenew: false, renewBeforeDays: 45 });
    expect(updated).toMatchObject({ autoRenew: false, renewBeforeDays: 45 });
    expect(await dal.deleteById(created!.id)).toMatchObject({ id: created!.id });
    expect(await dal.findById(created!.id)).toBeUndefined();
  });

  it("defaults autoRenew to false and renewBeforeDays to null", async () => {
    const created = await configs().create({});

    expect(created).toMatchObject({ autoRenew: false, renewBeforeDays: null });
  });

  it("counts the profiles that use a config", async () => {
    const dal = configs();

    expect(await dal.isConfigInUse(idOf("config", 1))).toBe(1);
    expect(await dal.isConfigInUse(idOf("config", 500))).toBe(0);
  });

  it("wraps failures in a DatabaseError", async () => {
    const dal = configs();

    await expect(dal.findById("x")).rejects.toThrow(DatabaseError);
    await expect(dal.create({ renewBeforeDays: "x" as never })).rejects.toThrow(DatabaseError);
    await expect(dal.updateById("x", {})).rejects.toThrow(DatabaseError);
    await expect(dal.deleteById("x")).rejects.toThrow(DatabaseError);
    await expect(dal.isConfigInUse("x")).rejects.toThrow(DatabaseError);
  });
});

describe("certificate profile DAL", () => {
  beforeAll(migrated);

  it("finds a profile by id", async () => {
    const found = await profiles().findById(idOf("profile", 2));

    expect(found).toMatchObject({ slug: "api-profile-2", enrollmentType: "api", apiConfigId: idOf("config", 2) });
    expect(await profiles().findById(idOf("profile", 5000))).toBeUndefined();
  });

  it("finds a profile with its certificate authority and API config", async () => {
    const found = await profiles().findByIdWithConfigs(idOf("profile", 2));

    expect(found).toMatchObject({
      id: idOf("profile", 2),
      projectId: idOf("project", 3),
      slug: "api-profile-2",
      apiConfig: { id: idOf("config", 2), autoRenew: true, renewBeforeDays: 14 },
      certificateAuthority: {
        id: idOf("authority", 3),
        projectId: idOf("project", 3),
        status: "active",
        name: "Issuing CA 3",
      },
    });
  });

  it("reports autoRenew false and no days for a config that does not renew", async () => {
    const found = await profiles().findByIdWithConfigs(idOf("profile", 1));

    expect(found?.apiConfig).toEqual({ id: idOf("config", 1), autoRenew: false, renewBeforeDays: undefined });
  });

  it("leaves out the authority and config a profile does not have", async () => {
    const id = idOf("profile", 777);
    await db("pki_certificate_profiles").insert({
      id,
      projectId: idOf("project", 1),
      slug: "bare",
      enrollmentType: "api",
    });

    const found = await profiles().findByIdWithConfigs(id);

    expect(found).toMatchObject({ id, slug: "bare" });
    expect(found?.apiConfig).toBeUndefined();
    expect(found?.certificateAuthority).toBeUndefined();
    expect(await profiles().findByIdWithConfigs(idOf("profile", 5000))).toBeUndefined();
  });

  it("wraps failures in a DatabaseError", async () => {
    await expect(profiles().findById("x")).rejects.toThrow(DatabaseError);
    await expect(profiles().findByIdWithConfigs("x")).rejects.toThrow(DatabaseError);
  });
});

describe("certificate profile functions", () => {
  beforeAll(migrated);

  it("creates the API config a profile will point at", async () => {
    const id = await createApiConfig(configs(), { autoRenew: true, renewBeforeDays: 10 });

    expect(await configs().findById(id)).toMatchObject({ autoRenew: true, renewBeforeDays: 10 });
  });

  it("creates it inside the profile's transaction", async () => {
    const dal = configs();
    let id = "";
    await dal.transaction(async (tx) => {
      id = await createApiConfig(dal, { autoRenew: false }, tx);
      expect(await db("pki_api_enrollment_configs").where({ id })).toHaveLength(0);
    });

    expect(await db("pki_api_enrollment_configs").where({ id })).toHaveLength(1);
  });

  it("updates the config of the existing profile", async () => {
    await updateApiConfig(configs(), { apiConfigId: idOf("config", 4) }, { autoRenew: true, renewBeforeDays: 90 });

    expect(await configs().findById(idOf("config", 4))).toMatchObject({ autoRenew: true, renewBeforeDays: 90 });
  });

  it("changes nothing without an apiConfig or a config to update", async () => {
    const before = await configs().findById(idOf("config", 6));

    await updateApiConfig(configs(), { apiConfigId: idOf("config", 6) }, undefined);
    await updateApiConfig(configs(), { apiConfigId: null }, { autoRenew: false });

    expect(await configs().findById(idOf("config", 6))).toEqual(before);
  });

  it("validates the apiConfig of a profile", () => {
    expect(apiConfigSchema.parse(undefined)).toBeUndefined();
    expect(apiConfigSchema.parse({})).toEqual({ autoRenew: false });
    expect(apiConfigSchema.parse({ autoRenew: true, renewBeforeDays: 365 })).toEqual({
      autoRenew: true,
      renewBeforeDays: 365,
    });
    expect(apiConfigSchema.safeParse({ renewBeforeDays: 0 }).success).toBe(false);
    expect(apiConfigSchema.safeParse({ renewBeforeDays: 366 }).success).toBe(false);
    expect(apiConfigSchema.safeParse({ autoRenew: "yes" }).success).toBe(false);
  });
});
