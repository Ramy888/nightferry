import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { noBrokenLink, noInvalidIndex, seededRowsRemain } from "../agree.ts";
import { TableName } from "../secret-tables.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

export const metadataCertificate: Target = {
  name: "metadata-certificate",
  migrations: "target/metadata-certificate/migrations",
  before: "20260227000000_base",
  migration: "20260227211617_add-certificate-to-resource-metadata",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    noInvalidIndex(TableName.ResourceMetadata),
    seededRowsRemain(TableName.ResourceMetadata, "metadata"),
    seededRowsRemain(TableName.Certificate, "certificate"),
    noBrokenLink(TableName.ResourceMetadata, "certificateId", TableName.Certificate),
    {
      name: "metadata of a certificate request names an existing one by its id and time",
      sql: `SELECT count(*)::int AS n
            FROM "${TableName.ResourceMetadata}" AS entry
            LEFT JOIN "${TableName.CertificateRequests}" AS request
              ON request."id" = entry."certificateRequestId" AND request."createdAt" = entry."certificateRequestCreatedAt"
            WHERE num_nonnulls(entry."certificateRequestId", entry."certificateRequestCreatedAt") > 0 AND request."id" IS NULL`,
    },
    {
      name: "every entry of metadata belongs to one thing",
      sql: `SELECT count(*)::int AS n
            FROM "${TableName.ResourceMetadata}"
            WHERE num_nonnulls("userId", "identityId", "secretId", "dynamicSecretId", "certificateId", "certificateRequestId") <> 1`,
    },
  ],
};
