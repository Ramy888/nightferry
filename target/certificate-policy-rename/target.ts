import type { Target } from "../../src/judge/target.ts";
import { noBrokenLink, seededRowsRemain } from "../agree.ts";
import { CertificateTableName as TableName } from "../certificate-slice.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters, UPDATED_PROFILES } from "./writers.ts";

const WITH_POLICY = `
  SELECT count(*)::int AS n
  FROM "${TableName.PkiCertificateProfile}" AS profile
  LEFT JOIN "${TableName.PkiCertificatePolicy}" AS policy ON policy."id" = profile."certificatePolicyId"`;

export const certificatePolicyRename: Target = {
  name: "certificate-policy-rename",
  migrations: "target/certificate-policy-rename/migrations",
  before: "20260112000000_base",
  migration: "20260112182952_rename-certificate-template-to-certificate-policy",
  seed,
  // People write these rows, not machines: a million would be unlike any real installation.
  rows: 100_000,
  oldWriters,
  newWriters,
  agree: [
    seededRowsRemain(TableName.PkiCertificatePolicy, "policy"),
    noBrokenLink(TableName.PkiCertificateProfile, "certificatePolicyId", TableName.PkiCertificatePolicy),
    {
      name: "every profile has a policy of its own project",
      sql: `${WITH_POLICY} WHERE policy."projectId" IS DISTINCT FROM profile."projectId"`,
    },
    {
      name: "a profile that nobody changed keeps its policy",
      sql: `${WITH_POLICY}
            WHERE profile."slug" LIKE 'profile-%'
              AND substring(profile."slug" FROM '[0-9]+$')::numeric > ${UPDATED_PROFILES}
              AND policy."name" IS DISTINCT FROM replace(profile."slug", 'profile-', 'policy-')`,
    },
  ],
};
