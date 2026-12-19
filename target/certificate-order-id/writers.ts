import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { issuer, issuerProject, newCertificate, revocation } from "../certificate-slice.ts";
import { idOf } from "../seeding.ts";
import { insertInto, updateByFilter, updateById } from "../statements.ts";
import { TableName } from "../tables.ts";

// The writers stay among the certificates that were never renewed, and exist in any seed of 1,000 rows or more.
const POOL = 100;
const inTen = (place: number) => (n: number) => idOf("certificate", (n % POOL) * 10 + place);
const revoked = inTen(7);
const renewal = inTen(8);
const renewed = inTen(9);

export const oldWriters: WriteStatement[] = [
  // internal-certificate-authority-service.ts, issueCertFromCa (certificateDAL.create), with the subject, fingerprints and
  // constraints that certificate-fns.ts, extractCertificateFields, reads from the certificate.
  insertInto("issue-certificate", TableName.Certificate, (n) => ({
    ...newCertificate(n),
    ...issuer(n),
    projectId: issuerProject(n),
    keyAlgorithm: "RSA_2048",
    signatureAlgorithm: "RSA_2048",
    subjectOrganization: "Example Inc",
    subjectOrganizationalUnit: null,
    subjectCountry: "US",
    subjectState: null,
    subjectLocality: null,
    subjectDomainComponents: null,
    fingerprintSha256: idOf("sha256", n),
    fingerprintSha1: idOf("sha1", n),
    isCA: false,
    pathLength: null,
  })),
  // certificate-service.ts, revokeCert (certificateDAL.update by id).
  updateByFilter("revoke-certificate", TableName.Certificate, revocation, revoked),
];

export const newWriters: WriteStatement[] = [
  // Issuing and revoking are the same in the next release: it leaves the order of a new certificate to the default.
  ...oldWriters,
  // certificate-fns.ts, linkRenewedCertificate (certificateDAL.updateById, twice). Upstream copies the order it has just
  // read from the original; a writer reads nothing, so a new order on a certificate without renewals stands in for it.
  updateById("join-order", TableName.Certificate, (n) => ({ orderId: idOf("order", n) }), renewal),
  updateById("link-renewal", TableName.Certificate, (n) => ({ renewedByCertificateId: renewal(n) }), renewed),
];
