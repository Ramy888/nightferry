import { createHash, randomBytes } from "node:crypto";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import {
  AUTHORITIES,
  CertificateTableName as TableName,
  issuer,
  issuerProject,
  newEarlyCertificate,
  revocation,
  without,
} from "../certificate-slice.ts";
import { idOf } from "../seeding.ts";
import { insertInto, type Row, updateByFilter, updateById } from "../statements.ts";
import { WAITING } from "./seed.ts";

const POOL = 100;
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

const active = (n: number): number => (n % AUTHORITIES) + 1;
const waiting = (n: number): number => (n % WAITING) + 1;
const encrypted = (text: string): Buffer => createHash("sha256").update(text).digest();

function tenYears(): Row {
  const notBefore = new Date();
  return { notBefore, notAfter: new Date(notBefore.getTime() + 10 * YEAR_MS) };
}

const certificateOf = (caId: string, n: number): Row => ({
  caId,
  encryptedCertificate: encrypted(`certificate-${n}`),
  encryptedCertificateChain: encrypted(`chain-${n}`),
});
const imported = (n: number): Row => certificateOf(idOf("pendingAuthority", waiting(n)), n);

/** The same in both releases. */
const unchanged: WriteStatement[] = [
  // certificate-authority-service.ts, createCa (certificateAuthorityDAL.create), for a root authority.
  insertInto("create-authority", TableName.CertificateAuthority, (n) => ({
    projectId: issuerProject(n),
    type: "root",
    organization: "Example Inc",
    ou: "Platform",
    country: "US",
    province: "California",
    locality: "San Francisco",
    friendlyName: `Root ${n}`,
    commonName: `Root ${n}`,
    status: "active",
    dn: `CN=Root ${n}, O=Example Inc, OU=Platform, C=US, ST=California, L=San Francisco`,
    keyAlgorithm: "RSA_2048",
    maxPathLength: -1,
    ...tenYears(),
    serialNumber: randomBytes(32).toString("hex"),
  })),
  // certificate-authority-service.ts, createCa (certificateAuthoritySecretDAL.create).
  insertInto("create-authority-key", TableName.CertificateAuthoritySecret, (n) => ({
    caId: idOf("newAuthority", waiting(n)),
    encryptedPrivateKey: encrypted(`key-${n}`),
  })),
  // certificate-authority-service.ts, updateCaById (certificateAuthorityDAL.updateById).
  updateById("enable-authority", TableName.CertificateAuthority, () => ({ status: "active" }), (n) => idOf("authority", active(n))),
  // certificate-service.ts, revokeCert (certificateDAL.update by id).
  updateByFilter("revoke-certificate", TableName.Certificate, revocation, (n) => idOf("certificate", (n % POOL) + 1)),
];

export const oldWriters: WriteStatement[] = [
  // certificate-authority-service.ts, issueCertFromCa (certificateDAL.create).
  insertInto("issue-certificate", TableName.Certificate, (n) => ({ ...newEarlyCertificate(n), caId: issuer(n).caId })),
  // certificate-authority-service.ts, importCertToCa (certificateAuthorityCertDAL.create).
  insertInto("import-authority-certificate", TableName.CertificateAuthorityCert, imported),
  ...unchanged,
];

export const newWriters: WriteStatement[] = [
  // certificate-authority-service.ts, issueCertFromCa (certificateDAL.create).
  insertInto("issue-certificate", TableName.Certificate, (n) => ({
    ...newEarlyCertificate(n),
    ...without(issuer(n), "certificateTemplateId"),
  })),
  // certificate-authority-service.ts, importCertToCa (certificateAuthorityCertDAL.create).
  insertInto("import-authority-certificate", TableName.CertificateAuthorityCert, (n) => ({
    ...imported(n),
    version: 1,
    caSecretId: idOf("pendingSecret", waiting(n)),
  })),
  // certificate-authority-service.ts, renewCaCert (certificateAuthorityCertDAL.create): a second certificate for an authority.
  insertInto("renew-authority-certificate", TableName.CertificateAuthorityCert, (n) => ({
    ...certificateOf(idOf("authority", active(n)), n),
    version: 2,
    caSecretId: idOf("authoritySecret", active(n)),
  })),
  // certificate-authority-service.ts, renewCaCert (certificateAuthorityDAL.updateById). Upstream names the certificate it has
  // just created; a writer does not know that id, so the authority's seeded certificate stands in for it.
  updateById(
    "activate-authority-certificate",
    TableName.CertificateAuthority,
    (n) => ({ activeCaCertId: idOf("authorityCert", active(n)), ...tenYears() }),
    (n) => idOf("authority", active(n)),
  ),
  ...unchanged,
];
