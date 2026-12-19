import { randomUUID } from "node:crypto";

import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { AUTHORITIES, CERTIFICATE_POOL, CONFIG_POOL, idOf } from "./ids.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

// What the running app sends at the "before" commit, with the values bound per attempt. Knex sorts the columns of
// an insert, so they come in alphabetical order.
export const certificateWriters: WriteStatement[] = [
  {
    // The insert of InternalCertificateAuthorityService's issue path (certificateDAL.create).
    name: "issue-certificate",
    sql: `insert into "certificates" ("altNames", "caCertId", "caId", "certificateTemplateId", "commonName", "extendedKeyUsages", "friendlyName", "keyUsages", "notAfter", "notBefore", "projectId", "serialNumber", "status") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning *`,
    params: (n) => {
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
    },
  },
  {
    // CertificateService.revokeCert (certificateDAL.update by id).
    name: "revoke-certificate",
    sql: `update "certificates" set "status" = $1, "revokedAt" = $2, "revocationReason" = $3 where ("id" = $4) returning *`,
    params: (n) => ["revoked", new Date(), 0, idOf("certificate", (n % CERTIFICATE_POOL) + 1)],
  },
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
