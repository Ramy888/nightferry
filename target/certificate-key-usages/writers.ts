import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { AUTHORITIES, issuer, newCertificate, newEarlyCertificate, revocation } from "../certificate-slice.ts";
import { idOf } from "../seeding.ts";
import { insertInto, type Row, updateByFilter, updateById } from "../statements.ts";
import { TableName } from "../tables.ts";
import { COLLECTIONS } from "./seed.ts";

const POOL = 100;
// The seeded template of this number belongs to the authority of the same number.
const templateNumber = (n: number): number => (n % AUTHORITIES) + 1;
const templateId = (n: number): string => idOf("template", templateNumber(n));

function templateWriters(keyUsages: Row): WriteStatement[] {
  const owner = (n: number): Row => ({
    caId: idOf("authority", templateNumber(n)),
    pkiCollectionId: idOf("collection", (n % COLLECTIONS) + 1),
  });
  const subject: Row = { commonName: ".*[.]example[.]com", subjectAlternativeName: ".*[.]example[.]com" };
  return [
    // certificate-template-service.ts, createCertTemplate (certificateTemplateDAL.create).
    insertInto("create-template", TableName.CertificateTemplate, (n) => ({
      ...{ ...owner(n), name: `created-${n}`, ...subject, ttl: "90d" },
      ...keyUsages,
    })),
    // certificate-template-service.ts, updateCertTemplate (certificateTemplateDAL.updateById).
    updateById(
      "update-template",
      TableName.CertificateTemplate,
      (n) => ({ ...owner(n), ...subject, name: `web-${templateNumber(n)}`, ttl: `${(n % 365) + 1}d`, ...keyUsages }),
      templateId,
    ),
  ];
}

// certificate-service.ts, revokeCert (certificateDAL.update by id), the same in both releases.
const revoke = updateByFilter("revoke-certificate", TableName.Certificate, revocation, (n) => idOf("certificate", (n % POOL) + 1));

export const oldWriters: WriteStatement[] = [
  ...templateWriters({}),
  // certificate-authority-service.ts, issueCertFromCa (certificateDAL.create); README.md says where it comes from.
  insertInto("issue-certificate", TableName.Certificate, (n) => ({
    ...newEarlyCertificate(n),
    ...issuer(n),
    certificateTemplateId: templateId(n),
  })),
  revoke,
];

export const newWriters: WriteStatement[] = [
  ...templateWriters({ keyUsages: ["digitalSignature", "keyEncipherment"] }),
  // certificate-authority-service.ts, issueCertFromCa (certificateDAL.create).
  insertInto("issue-certificate", TableName.Certificate, (n) => ({
    ...newCertificate(n),
    ...issuer(n),
    certificateTemplateId: templateId(n),
  })),
  revoke,
];
