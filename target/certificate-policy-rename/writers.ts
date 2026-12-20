import { randomUUID } from "node:crypto";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { AUTHORITIES, CertificateTableName as TableName, issuer, issuerProject, PROJECTS } from "../certificate-slice.ts";
import { idOf } from "../seeding.ts";
import { insertInto, updateById } from "../statements.ts";
import { CONFIGS } from "./seed.ts";

const POOL = 100;
/** Each release updates profiles of its own, so that neither can hide that a write of the other was lost. */
export const UPDATED_PROFILES = 2 * POOL;
const OTHER_POLICIES = 39;

/** Another template of the same project for a profile, a different one every time `n` has gone through the pool. */
const otherPolicy = (profile: number, n: number): string =>
  idOf("policy", profile + PROJECTS * (1 + (Math.floor(n / POOL) % OTHER_POLICIES)));

/** The same calls in both releases; only the names of the table and of the column differ. */
function release(policies: string, policyId: string, firstProfile: number): WriteStatement[] {
  const profile = (n: number): number => firstProfile + (n % POOL);
  return [
    // Before: certificate-template-v2-service.ts, createTemplateV2 (certificateTemplateV2DAL.create).
    // After: certificate-policy-service.ts, createPolicy (certificatePolicyDAL.create).
    insertInto("create-policy", policies, (n) => ({
      projectId: issuerProject(n),
      name: `created-${randomUUID()}`,
      description: "Web servers",
      subject: JSON.stringify([{ type: "common_name", allowed: ["*.example.com"] }]),
      sans: JSON.stringify([{ type: "dns_name", allowed: ["*.example.com"] }]),
      keyUsages: JSON.stringify({ allowed: ["digital_signature", "key_encipherment"] }),
      extendedKeyUsages: JSON.stringify({ allowed: ["server_auth"] }),
      algorithms: JSON.stringify({ signature: ["RSA-SHA256"], keyAlgorithm: ["RSA_2048"] }),
      validity: JSON.stringify({ max: "90d" }),
    })),
    // Before: certificate-template-v2-service.ts, updateTemplateV2 (certificateTemplateV2DAL.updateById).
    // After: certificate-policy-service.ts, updatePolicy (certificatePolicyDAL.updateById).
    updateById(
      "update-policy",
      policies,
      (n) => ({ description: `Changed ${n} times`, validity: JSON.stringify({ max: `${(n % 365) + 1}d` }) }),
      (n) => idOf("policy", (n % POOL) + 1),
    ),
    // certificate-profile-service.ts, createProfile (certificateProfileDAL.create), for enrollment over the API.
    insertInto("create-profile", TableName.PkiCertificateProfile, (n) => ({
      projectId: issuerProject(n),
      caId: issuer(n).caId,
      [policyId]: idOf("policy", (n % AUTHORITIES) + 1),
      slug: `created-${randomUUID()}`,
      description: "Web servers",
      enrollmentType: "api",
      issuerType: "ca",
      estConfigId: null,
      apiConfigId: idOf("apiConfig", (n % CONFIGS) + 1),
      acmeConfigId: null,
      externalConfigs: null,
    })),
    // certificate-profile-service.ts, updateProfile (certificateProfileDAL.updateById).
    updateById(
      "update-profile",
      TableName.PkiCertificateProfile,
      (n) => ({ [policyId]: otherPolicy(profile(n), n), description: `Changed ${n} times` }),
      (n) => idOf("profile", profile(n)),
    ),
  ];
}

export const oldWriters: WriteStatement[] = release(TableName.PkiCertificateTemplateV2, "certificateTemplateId", 1);

export const newWriters: WriteStatement[] = release(TableName.PkiCertificatePolicy, "certificatePolicyId", POOL + 1);
