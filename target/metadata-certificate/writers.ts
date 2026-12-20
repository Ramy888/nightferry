import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { revocation } from "../certificate-slice.ts";
import { TableName } from "../secret-tables.ts";
import { idOf } from "../seeding.ts";
import { insertInto, updateByFilter, type Row } from "../statements.ts";
import { ORGANIZATIONS, requestedAt, SECRETS } from "./seed.ts";

const POOL = 100;
const pooled = (n: number): number => (n % POOL) + 1;

const entry = (n: number): Row => ({ key: "owner", value: `team-${n}`, orgId: idOf("organization", (n % ORGANIZATIONS) + 1) });

export const oldWriters: WriteStatement[] = [
  // secret-v2-bridge-fns.ts, fnSecretBulkInsert and fnSecretBulkUpdate (resourceMetadataDAL.insertMany); README.md says where
  // it comes from.
  insertInto("add-secret-metadata", TableName.ResourceMetadata, (n) => ({ ...entry(n), secretId: idOf("secret", (n % SECRETS) + 1) })),
  // certificate-service.ts, revokeCert (certificateDAL.update by id).
  updateByFilter("revoke-certificate", TableName.Certificate, revocation, (n) => idOf("certificate", pooled(n))),
];

export const newWriters: WriteStatement[] = [
  ...oldWriters,
  // resource-metadata-fns.ts, insertMetadataForCertificate (resourceMetadataDAL.insertMany).
  insertInto("add-certificate-metadata", TableName.ResourceMetadata, (n) => ({
    ...entry(n),
    certificateId: idOf("certificate", pooled(n)),
  })),
  // resource-metadata-fns.ts, insertMetadataForCertificateRequest (resourceMetadataDAL.insertMany).
  insertInto("add-certificate-request-metadata", TableName.ResourceMetadata, (n) => ({
    ...entry(n),
    certificateRequestId: idOf("certificateRequest", pooled(n)),
    certificateRequestCreatedAt: requestedAt(pooled(n)),
  })),
];
