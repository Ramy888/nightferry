import { randomUUID } from "node:crypto";

import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { AUTHORITIES, CERTIFICATE_POOL, CONFIG_POOL, idOf } from "./ids.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

function issuedCertificate(n: number): unknown[] {
  const authority = (n % AUTHORITIES) + 1;
  const commonName = `issued-${n}.example.com`;
  const notBefore = new Date();
  return [
    `www.${commonName}`,
    idOf("authorityCert", authority),
    idOf("authority", authority),
    idOf("template", 1),
    commonName,
    ["serverAuth"],
    commonName,
    ["digitalSignature", "keyEncipherment"],
    new Date(notBefore.getTime() + 397 * DAY_MS),
    notBefore,
    idOf("project", authority),
    randomUUID().replaceAll("-", ""),
    "active",
  ];
}

const revokeCertificate: WriteStatement = {
  // CertificateService.revokeCert (certificateDAL.update by id).
  name: "revoke-certificate",
  sql: `update "certificates" set "status" = $1, "revokedAt" = $2, "revocationReason" = $3 where ("id" = $4) returning *`,
  params: (n) => ["revoked", new Date(), 0, idOf("certificate", (n % CERTIFICATE_POOL) + 1)],
};

// What the running app sends at the "before" commit, with the values bound per attempt. Knex sorts the columns of
// an insert, so they come in alphabetical order.
export const certificateWriters: WriteStatement[] = [
  {
    // The insert of InternalCertificateAuthorityService's issue path (certificateDAL.create).
    name: "issue-certificate",
    sql: `insert into "certificates" ("altNames", "caCertId", "caId", "certificateTemplateId", "commonName", "extendedKeyUsages", "friendlyName", "keyUsages", "notAfter", "notBefore", "projectId", "serialNumber", "status") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning *`,
    params: issuedCertificate,
  },
  revokeCertificate,
  {
    // CertificateProfileService.createProfile (apiEnrollmentConfigDAL.create).
    name: "create-api-config",
    sql: `insert into "pki_api_enrollment_configs" ("autoRenew", "autoRenewDays") values ($1, $2) returning *`,
    params: (n) => [n % 2 === 0, 30 + (n % 60)],
  },
  {
    // CertificateProfileService.updateProfile (apiEnrollmentConfigDAL.updateById).
    name: "update-api-config",
    sql: `update "pki_api_enrollment_configs" set "autoRenew" = $1, "autoRenewDays" = $2 where "id" = $3 returning *`,
    params: (n) => [true, 30 + (n % 60), idOf("config", (n % CONFIG_POOL) + 1)],
  },
];

// Upstream's schema for the next release allows 1 to 30 days. Staying below 30 also keeps these values apart from the
// ones the running app writes, so a setting that was overwritten shows.
const renewBeforeDays = (n: number): number => 1 + (n % 29);

// What the next release sends, at the commit that has the migration.
export const nextCertificateWriters: WriteStatement[] = [
  {
    // internal-certificate-authority-service.ts, issueCertFromCa (certificateDAL.create). Without a requested signature
    // algorithm it stores the authority's key algorithm.
    name: "issue-certificate",
    sql: `insert into "certificates" ("altNames", "caCertId", "caId", "certificateTemplateId", "commonName", "extendedKeyUsages", "friendlyName", "keyAlgorithm", "keyUsages", "notAfter", "notBefore", "projectId", "serialNumber", "signatureAlgorithm", "status") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) returning *`,
    params: (n) => {
      const values = issuedCertificate(n);
      return [...values.slice(0, 7), "RSA_2048", ...values.slice(7, 12), "RSA_2048", ...values.slice(12)];
    },
  },
  {
    // certificate-v3-service.ts, issueCertificateFromProfile (certificateDAL.updateById). Upstream updates the
    // certificate it has just issued; a seeded one stands in for it.
    name: "set-certificate-renewal",
    sql: `update "certificates" set "profileId" = $1, "renewBeforeDays" = $2 where "id" = $3 returning *`,
    params: (n) => [idOf("profile", (n % CONFIG_POOL) + 1), renewBeforeDays(n), idOf("certificate", (n % CERTIFICATE_POOL) + 1)],
  },
  revokeCertificate,
  {
    // certificate-profile-service.ts, createProfile (apiEnrollmentConfigDAL.create).
    name: "create-api-config",
    sql: `insert into "pki_api_enrollment_configs" ("autoRenew", "renewBeforeDays") values ($1, $2) returning *`,
    params: (n) => [n % 2 === 0, renewBeforeDays(n)],
  },
  {
    // certificate-profile-service.ts, updateProfile (apiEnrollmentConfigDAL.updateById).
    name: "update-api-config",
    sql: `update "pki_api_enrollment_configs" set "autoRenew" = $1, "renewBeforeDays" = $2 where "id" = $3 returning *`,
    params: (n) => [true, renewBeforeDays(n), idOf("config", (n % CONFIG_POOL) + 1)],
  },
];
