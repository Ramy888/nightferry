import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { noBrokenLink, noInvalidIndex, seededRowsRemain } from "../agree.ts";
import { TableName } from "../tables.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

export const certificateRequestIndex: Target = {
  name: "certificate-request-index",
  migrations: "target/certificate-request-index/migrations",
  before: "20260608000000_base",
  migration: "20260608123213_add-certificate-requests-certificate-id-index",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    noInvalidIndex(TableName.CertificateRequests),
    noInvalidIndex(TableName.Certificate),
    seededRowsRemain(TableName.CertificateRequests, "certificateRequest"),
    seededRowsRemain(TableName.Certificate, "certificate"),
    noBrokenLink(TableName.CertificateRequests, "certificateId", TableName.Certificate),
    {
      name: "a certificate request has a certificate exactly when it is issued",
      sql: `SELECT count(*)::int AS n
            FROM "${TableName.CertificateRequests}"
            WHERE ("status" = 'issued') <> ("certificateId" IS NOT NULL)`,
    },
  ],
};
