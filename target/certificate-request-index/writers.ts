import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { oldWriters as certificateWriters } from "../certificate-order-id/writers.ts";
import { issuer, issuerProject, newCertificate } from "../certificate-slice.ts";
import { idOf } from "../seeding.ts";
import { insertInto } from "../statements.ts";
import { TableName } from "../tables.ts";
import { PROFILES } from "./seed.ts";

const POOL = 100;
// The seed leaves request number 8 of every ten pending, and has a certificate of the same number.
const pending = (n: number): number => (n % POOL) * 10 + 8;

export const oldWriters: WriteStatement[] = [
  // certificate-request-service.ts, createCertificateRequest (certificateRequestDAL.create).
  insertInto("create-certificate-request", TableName.CertificateRequests, (n) => {
    const { commonName, keyUsages, extendedKeyUsages, notBefore, notAfter } = newCertificate(n);
    return {
      ...{ commonName, keyUsages, extendedKeyUsages, notBefore, notAfter },
      status: "pending",
      projectId: issuerProject(n),
      caId: issuer(n).caId,
      profileId: idOf("profile", (n % PROFILES) + 1),
      altNames: JSON.stringify([{ type: "dns_name", value: commonName }]),
      keyAlgorithm: "RSA_2048",
      signatureAlgorithm: "RSA-SHA256",
      ttl: "90d",
      enrollmentType: "api",
      createdAt: new Date(),
    };
  }),
  {
    // certificate-request-dal.ts, attachCertificate.
    name: "attach-certificate",
    sql: `update "${TableName.CertificateRequests}" set "certificateId" = $1, "status" = $2, "pendingMessage" = $3 where "id" = $4 and "status" in ($5, $6, $7) returning *`,
    params: (n) => [
      ...[idOf("certificate", pending(n)), "issued", null, idOf("certificateRequest", pending(n))],
      ...["pending", "pending_validation", "issued"],
    ],
  },
  // certificate-service.ts, revokeCert (certificateDAL.update by id); README.md says where it comes from.
  ...certificateWriters.filter(({ name }) => name === "revoke-certificate"),
];

// The release that brings the migration changes nothing else.
export const newWriters: WriteStatement[] = oldWriters;
