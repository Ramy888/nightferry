import { close, connect } from "../../src/rehearsal/db.ts";
import { AUTHORITIES, idSql, PROJECTS, TEMPLATES } from "./ids.ts";
import { TableName } from "./src/schema.ts";

const DAY = "INTERVAL '1 day'";

/**
 * Fills the slice in a few set-based statements: `rows` certificates across 50 projects and 20 authorities, 1 in 10
 * expired and 1 in 50 revoked, and `max(100, rows / 100)` API enrollment configs, half with autoRenew and a value in
 * autoRenewDays, each with its profile. Every id comes from its kind and number, see `idOf`.
 */
export async function seed(url: string, rows: number): Promise<void> {
  if (!Number.isInteger(rows) || rows < 0) {
    throw new RangeError("rows must be a non-negative integer");
  }
  const configs = Math.max(100, Math.floor(rows / 100));
  const client = await connect(url);
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO "${TableName.Project}" ("id")
       SELECT ${idSql("project", "g")}::text FROM generate_series(1, $1::int) AS g`,
      [PROJECTS],
    );
    await client.query(
      `INSERT INTO "${TableName.CertificateAuthority}" ("id", "projectId", "status", "name")
       SELECT ${idSql("authority", "g")}, ${idSql("project", "g")}::text, 'active', 'Issuing CA ' || g
       FROM generate_series(1, $1::int) AS g`,
      [AUTHORITIES],
    );
    await client.query(
      `INSERT INTO "certificate_authority_certs" ("id") SELECT ${idSql("authorityCert", "g")} FROM generate_series(1, $1::int) AS g`,
      [AUTHORITIES],
    );
    await client.query(
      `INSERT INTO "certificate_templates" ("id") SELECT ${idSql("template", "g")} FROM generate_series(1, $1::int) AS g`,
      [TEMPLATES],
    );
    await client.query(
      `INSERT INTO "${TableName.PkiApiEnrollmentConfig}" ("id", "autoRenew", "autoRenewDays")
       SELECT ${idSql("config", "g")},
              g % 2 = 0,
              CASE WHEN g % 2 = 0 THEN (ARRAY[7, 14, 30, 60])[g / 2 % 4 + 1] END
       FROM generate_series(1, $1::int) AS g`,
      [configs],
    );
    await client.query(
      `INSERT INTO "${TableName.PkiCertificateProfile}"
         ("id", "projectId", "caId", "certificateTemplateId", "slug", "enrollmentType", "apiConfigId")
       SELECT ${idSql("profile", "g")},
              ${idSql("project", `g % ${PROJECTS} + 1`)}::text,
              ${idSql("authority", `g % ${AUTHORITIES} + 1`)},
              ${idSql("template", `g % ${TEMPLATES} + 1`)},
              'api-profile-' || g,
              'api',
              ${idSql("config", "g")}
       FROM generate_series(1, $1::int) AS g`,
      [configs],
    );
    await client.query(
      `INSERT INTO "${TableName.Certificate}"
         ("id", "caId", "caCertId", "certificateTemplateId", "profileId", "projectId", "status", "serialNumber",
          "friendlyName", "commonName", "altNames", "notBefore", "notAfter", "revokedAt", "revocationReason",
          "keyUsages", "extendedKeyUsages")
       SELECT ${idSql("certificate", "g")},
              ${idSql("authority", `g % ${AUTHORITIES} + 1`)},
              ${idSql("authorityCert", `g % ${AUTHORITIES} + 1`)},
              ${idSql("template", `g % ${TEMPLATES} + 1`)},
              ${idSql("profile", "g % $2::int + 1")},
              ${idSql("project", `g % ${PROJECTS} + 1`)}::text,
              CASE WHEN g % 50 = 1 THEN 'revoked' WHEN g % 10 = 0 THEN 'expired' ELSE 'active' END,
              upper(md5('serial-' || g)),
              name, name,
              CASE WHEN g % 3 = 0 THEN NULL ELSE 'www.' || name END,
              issued, issued + 397 * ${DAY},
              CASE WHEN g % 50 = 1 THEN NOW() - (g % 30) * ${DAY} END,
              CASE WHEN g % 50 = 1 THEN g % 5 END,
              ARRAY['digitalSignature', 'keyEncipherment'],
              ARRAY['serverAuth']
       FROM (
         SELECT g,
                (ARRAY['api', 'web', 'db', 'auth', 'mail', 'vpn'])[g % 6 + 1] || '-' || g || '.' ||
                  (ARRAY['example.com', 'corp.internal', 'acme.io'])[g % 3 + 1] AS name,
                CASE WHEN g % 10 = 0 THEN NOW() - (400 + g % 200) * ${DAY}
                     ELSE NOW() - (g % 300) * ${DAY} END AS issued
         FROM generate_series(1, $1::int) AS g
       ) AS source`,
      [rows, configs],
    );
    await client.query("COMMIT");
    await client.query("VACUUM ANALYZE");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await close(client);
  }
}
