import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { issuer, issuerProject, newCertificate, revocation } from "../certificate-slice.ts";
import { idOf } from "../seeding.ts";
import { insertInto, updateByFilter } from "../statements.ts";
import { TableName } from "../tables.ts";

const POOL = 100;

// certificate-service.ts, revokeCert (certificateDAL.update by id), the same in both releases.
const revoke = updateByFilter("revoke-certificate", TableName.Certificate, revocation, (n) => idOf("certificate", (n % POOL) + 1));

export const oldWriters: WriteStatement[] = [
  // certificate-authority-service.ts, issueCertFromCa (certificateDAL.create).
  insertInto("issue-certificate", TableName.Certificate, (n) => ({ ...newCertificate(n), ...issuer(n) })),
  revoke,
];

export const newWriters: WriteStatement[] = [
  // certificate-authority-service.ts, issueCertFromCa (certificateDAL.create).
  insertInto("issue-certificate", TableName.Certificate, (n) => ({ ...newCertificate(n), ...issuer(n), projectId: issuerProject(n) })),
  // certificate-service.ts, importCert (certificateDAL.create): a certificate that no authority here issued.
  insertInto("import-certificate", TableName.Certificate, (n) => ({ ...newCertificate(n), projectId: issuerProject(n) })),
  revoke,
];
