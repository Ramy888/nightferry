import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { noBrokenLink, noInvalidIndex, seededRowsRemain } from "../agree.ts";
import { CertificateTableName as TableName } from "../certificate-slice.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

export const certificateExpiryIndex: Target = {
  name: "certificate-expiry-index",
  migrations: "target/certificate-expiry-index/migrations",
  before: "20260316000000_base",
  migration: "20260316124623_certificate-cleanup",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    noInvalidIndex(TableName.Certificate),
    seededRowsRemain(TableName.Certificate, "certificate"),
    noBrokenLink(TableName.Certificate, "projectId", TableName.Project),
    {
      name: "no project has clean-up settings that nobody chose",
      sql: `SELECT count(*)::int AS n FROM "${TableName.CertificateCleanupConfig}"`,
    },
  ],
};
