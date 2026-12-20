import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { oldWriters as certificateWriters } from "../certificate-order-id/writers.ts";
import { importedCertificate } from "../certificate-slice.ts";
import { idOf } from "../seeding.ts";
import { insertInto, updateByFilter } from "../statements.ts";
import { TableName } from "../tables.ts";
import { APPLICATIONS } from "./seed.ts";

const POOL = 100;

export const oldWriters: WriteStatement[] = [
  // issueCertFromCa and revokeCert, as `../certificate-order-id` sends them; README.md says where they come from.
  ...certificateWriters,
  // certificate-service.ts, importCert (certificateDAL.create).
  insertInto("import-certificate", TableName.Certificate, (n) => ({
    ...importedCertificate(n),
    applicationId: null,
    subjectDomainComponents: null,
    keyAlgorithm: "RSA_2048",
    signatureAlgorithm: "RSA-SHA256",
  })),
  // certificate-service.ts, assignCertificateToApplication (certificateDAL.update by id). It stays among the imported
  // certificates, of which half are broken, so that it meets the rows the migration changes.
  updateByFilter(
    "assign-certificate",
    TableName.Certificate,
    (n) => ({ applicationId: idOf("application", (Math.floor(n / POOL) % APPLICATIONS) + 1) }),
    (n) => idOf("certificate", (n % POOL) * 10 + 4),
  ),
];

// The release that brings the migration changes no write.
export const newWriters: WriteStatement[] = oldWriters;
