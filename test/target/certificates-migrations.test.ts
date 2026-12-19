import { knex } from "knex";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateTo } from "../../target/certificates/migrate.ts";
import { byCode, CERT_MIGRATIONS, dropTargetDatabase, freshDatabase, withClient } from "./support.ts";

const DATABASE = "nf_test_cert_migrations";
const DIRECTORY = new URL("../../target/certificates/migrations", import.meta.url).pathname;
let url: string;

beforeAll(async () => {
  url = await freshDatabase(DATABASE);
});

afterAll(() => dropTargetDatabase(DATABASE));

interface Column {
  column_name: string;
  is_nullable: string;
  column_default: string | null;
  data_type: string;
  character_maximum_length: number | null;
}

const columns = (table: string): Promise<Record<string, Column>> =>
  withClient(url, async (c) => {
    const { rows } = await c.query<Column>(
      `SELECT column_name, is_nullable, column_default, data_type, character_maximum_length
       FROM information_schema.columns WHERE table_name = $1`,
      [table],
    );
    return Object.fromEntries(rows.map((row) => [row.column_name, row]));
  });

interface ForeignKey {
  ref: string;
  onDelete: string;
}

const DELETE_RULES: Record<string, string> = { a: "no action", c: "cascade", n: "set null" };

const foreignKeys = (table: string): Promise<Record<string, ForeignKey>> =>
  withClient(url, async (c) => {
    const { rows } = await c.query<{ col: string; ref: string; del: string }>(
      `SELECT a.attname AS col, c.confrelid::regclass::text AS ref, c.confdeltype AS del
       FROM pg_constraint c
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
       WHERE c.contype = 'f' AND c.conrelid = $1::regclass`,
      [table],
    );
    return Object.fromEntries(
      rows.map((row) => [row.col, { ref: row.ref, onDelete: DELETE_RULES[row.del]! }]),
    );
  });

const indexes = (table: string): Promise<Record<string, string>> =>
  withClient(url, async (c) => {
    const { rows } = await c.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = $1",
      [table],
    );
    return Object.fromEntries(rows.map((row) => [row.indexname, row.indexdef]));
  });

const triggers = (table: string): Promise<string[]> =>
  withClient(url, async (c) => {
    const { rows } = await c.query<{ tgname: string }>(
      "SELECT tgname FROM pg_trigger WHERE tgrelid = $1::regclass AND NOT tgisinternal",
      [table],
    );
    return rows.map((row) => row.tgname);
  });

const names = (record: Record<string, unknown>) => Object.keys(record).sort(byCode);

const notNull = (cols: Record<string, Column>) =>
  Object.values(cols)
    .filter((c) => c.is_nullable === "NO")
    .map((c) => c.column_name)
    .sort(byCode);

const BASE_CERTIFICATE_COLUMNS = [
  "altNames",
  "caCertId",
  "caId",
  "certificateTemplateId",
  "commonName",
  "createdAt",
  "extendedKeyUsages",
  "friendlyName",
  "id",
  "keyUsages",
  "notAfter",
  "notBefore",
  "pkiSubscriberId",
  "profileId",
  "projectId",
  "revocationReason",
  "revokedAt",
  "serialNumber",
  "status",
  "updatedAt",
];

const RENEWAL_COLUMNS = [
  "keyAlgorithm",
  "renewBeforeDays",
  "renewalError",
  "renewedByCertificateId",
  "renewedFromCertificateId",
  "signatureAlgorithm",
];

const BASE_NOT_NULL = [
  "commonName",
  "createdAt",
  "friendlyName",
  "id",
  "notAfter",
  "notBefore",
  "projectId",
  "serialNumber",
  "status",
  "updatedAt",
];

describe("certificates migrations", () => {
  it("the base creates certificates as they stand before the upstream migration", async () => {
    await migrateTo(url, CERT_MIGRATIONS.base);

    const cols = await columns("certificates");
    expect(names(cols)).toEqual(BASE_CERTIFICATE_COLUMNS);
    expect(notNull(cols)).toEqual(BASE_NOT_NULL);
    expect(cols.id!.column_default).toBe("gen_random_uuid()");
    expect(cols.createdAt!.column_default).toBe("CURRENT_TIMESTAMP");
    expect(cols.notAfter!.data_type).toBe("timestamp with time zone");
    expect(cols.revocationReason!.data_type).toBe("integer");
    expect(cols.altNames!.character_maximum_length).toBe(4096);
    expect(cols.serialNumber!.character_maximum_length).toBe(255);
    expect(cols.keyUsages!.data_type).toBe("ARRAY");

    expect(await foreignKeys("certificates")).toEqual({
      caId: { ref: "certificate_authorities", onDelete: "cascade" },
      caCertId: { ref: "certificate_authority_certs", onDelete: "no action" },
      certificateTemplateId: { ref: "certificate_templates", onDelete: "set null" },
      projectId: { ref: "projects", onDelete: "cascade" },
      pkiSubscriberId: { ref: "pki_subscribers", onDelete: "set null" },
      profileId: { ref: "pki_certificate_profiles", onDelete: "set null" },
    });

    const idx = await indexes("certificates");
    expect(names(idx)).toEqual(
      ["certificates_pkey", "certificates_profileid_index", "certificates_serialnumber_unique"].sort(byCode),
    );
    expect(idx.certificates_serialnumber_unique).toContain("UNIQUE");
    expect(await triggers("certificates")).toEqual(["certificates_updatedAt"]);
  });

  it("the base creates the API enrollment configs with autoRenewDays", async () => {
    const cols = await columns("pki_api_enrollment_configs");

    expect(names(cols)).toEqual(["autoRenew", "autoRenewDays", "createdAt", "id", "updatedAt"]);
    expect(cols.autoRenew!.column_default).toBe("false");
    expect(cols.autoRenewDays!.is_nullable).toBe("YES");
    expect(cols.autoRenewDays!.data_type).toBe("integer");
    expect(notNull(cols)).toEqual(["createdAt", "id", "updatedAt"]);
    expect(await triggers("pki_api_enrollment_configs")).toEqual(["pki_api_enrollment_configs_updatedAt"]);
  });

  it("the base gives the parent tables only what the slice uses", async () => {
    expect(names(await columns("projects"))).toEqual(["id"]);
    expect(names(await columns("certificate_authorities"))).toEqual(["id", "name", "projectId", "status"]);
    expect(names(await columns("pki_certificate_profiles"))).toEqual(
      [
        "apiConfigId",
        "caId",
        "certificateTemplateId",
        "createdAt",
        "description",
        "enrollmentType",
        "estConfigId",
        "id",
        "projectId",
        "slug",
        "updatedAt",
      ].sort(byCode),
    );
    for (const table of ["certificate_authority_certs", "certificate_templates", "pki_subscribers"]) {
      // eslint-disable-next-line no-await-in-loop -- one table after another
      expect(names(await columns(table))).toEqual(["id"]);
    }
  });

  it("stamps updatedAt on every update of a certificate", async () => {
    const stamps = await withClient(url, async (c) => {
      await c.query(`INSERT INTO projects (id) VALUES ('p1')`);
      await c.query(
        `INSERT INTO certificates (status, "serialNumber", "friendlyName", "commonName", "notBefore", "notAfter",
                                   "projectId", "updatedAt")
         VALUES ('active', 's1', 'f', 'c', now(), now(), 'p1', now() - interval '1 day')`,
      );
      await c.query(`UPDATE certificates SET status = 'revoked'`);
      const { rows } = await c.query<{ fresh: boolean }>(
        `SELECT "updatedAt" > now() - interval '1 minute' AS fresh FROM certificates`,
      );
      await c.query("DELETE FROM certificates");
      await c.query("DELETE FROM projects");
      return rows;
    });

    expect(stamps).toEqual([{ fresh: true }]);
  });

  it("the upstream migration adds the renewal columns, nullable, with self-referencing keys and indexes", async () => {
    await migrateTo(url, CERT_MIGRATIONS.autoRenewal);

    const cols = await columns("certificates");
    expect(names(cols)).toEqual([...BASE_CERTIFICATE_COLUMNS, ...RENEWAL_COLUMNS].sort(byCode));
    expect(notNull(cols)).toEqual(BASE_NOT_NULL);
    expect(cols.renewBeforeDays!.data_type).toBe("integer");
    expect(cols.renewalError!.data_type).toBe("text");
    expect(cols.keyAlgorithm!.character_maximum_length).toBe(255);
    expect(cols.signatureAlgorithm!.character_maximum_length).toBe(255);

    const keys = await foreignKeys("certificates");
    expect(keys.renewedFromCertificateId).toEqual({ ref: "certificates", onDelete: "set null" });
    expect(keys.renewedByCertificateId).toEqual({ ref: "certificates", onDelete: "set null" });
    expect(Object.keys(keys)).toHaveLength(8);

    expect(names(await indexes("certificates"))).toEqual(
      [
        "certificates_pkey",
        "certificates_profileid_index",
        "certificates_serialnumber_unique",
        "certificates_renewbeforedays_index",
        "certificates_renewedbycertificateid_index",
        "certificates_renewedfromcertificateid_index",
      ].sort(byCode),
    );
  });

  it("the upstream migration renames autoRenewDays to renewBeforeDays", async () => {
    const cols = await columns("pki_api_enrollment_configs");

    expect(names(cols)).toEqual(["autoRenew", "createdAt", "id", "renewBeforeDays", "updatedAt"]);
    expect(cols.renewBeforeDays!.is_nullable).toBe("YES");
  });

  it("down goes back to the base schema", async () => {
    const db = knex({ client: "pg", connection: url });
    try {
      await db.migrate.down({ directory: DIRECTORY });
    } finally {
      await db.destroy();
    }

    expect(names(await columns("certificates"))).toEqual(BASE_CERTIFICATE_COLUMNS);
    expect(names(await indexes("certificates"))).toEqual(
      ["certificates_pkey", "certificates_profileid_index", "certificates_serialnumber_unique"].sort(byCode),
    );
    expect(Object.keys(await foreignKeys("certificates"))).toHaveLength(6);
    expect(names(await columns("pki_api_enrollment_configs"))).toEqual([
      "autoRenew",
      "autoRenewDays",
      "createdAt",
      "id",
      "updatedAt",
    ]);
  });

  it("can be repeated, and records each migration once", async () => {
    await migrateTo(url, CERT_MIGRATIONS.autoRenewal);
    await migrateTo(url, CERT_MIGRATIONS.base);
    await migrateTo(url, "latest");
    await migrateTo(url, `${CERT_MIGRATIONS.autoRenewal}.ts`);

    const recorded = await withClient(url, (c) =>
      c.query<{ name: string }>("SELECT name FROM knex_migrations ORDER BY id"),
    );
    expect(recorded.rows.map((row) => row.name)).toEqual([
      `${CERT_MIGRATIONS.base}.ts`,
      `${CERT_MIGRATIONS.autoRenewal}.ts`,
    ]);
    expect(names(await columns("certificates"))).toEqual(
      [...BASE_CERTIFICATE_COLUMNS, ...RENEWAL_COLUMNS].sort(byCode),
    );
  });

  it("rejects a name that is not a migration", async () => {
    await expect(migrateTo(url, "20990101000000_nothing")).rejects.toThrow(RangeError);
  });

  it("rolls everything back to nothing", async () => {
    const db = knex({ client: "pg", connection: url });
    try {
      await db.migrate.rollback({ directory: DIRECTORY }, true);
    } finally {
      await db.destroy();
    }

    const gone = await withClient(url, (c) =>
      c.query("SELECT to_regclass('certificates') AS a, to_regclass('projects') AS b"),
    );
    expect(gone.rows[0]).toEqual({ a: null, b: null });
  });
});
