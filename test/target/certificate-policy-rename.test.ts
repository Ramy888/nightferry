import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { certificatePolicyRename } from "../../target/certificate-policy-rename/target.ts";
import { insert, updateById } from "./certificate-queries.ts";
import { sliceChecks } from "./slice-contract.ts";

const POLICY = [
  ...["projectId", "name", "description", "subject", "sans", "keyUsages", "extendedKeyUsages", "algorithms", "validity"],
];
const PROFILE = [
  ...["projectId", "caId", "slug", "description", "enrollmentType", "issuerType", "estConfigId", "apiConfigId", "acmeConfigId"],
  "externalConfigs",
];

const queries = (db: Knex, policies: string, policyId: string) => [
  insert(db, policies, POLICY),
  updateById(db, policies, ["description", "validity"]),
  insert(db, "pki_certificate_profiles", [...PROFILE, policyId]),
  updateById(db, "pki_certificate_profiles", [policyId, "description"]),
];

describe("certificate-policy-rename", () => {
  const { prepare, cleanUp, checks } = sliceChecks(certificatePolicyRename, {
    rows: 1000,
    oldQueries: (db) => queries(db, "pki_certificate_templates_v2", "certificateTemplateId"),
    newQueries: (db) => queries(db, "pki_certificate_policies", "certificatePolicyId"),
    shapes: [
      {
        name: "profiles of every kind, each with a template of its project",
        sql: `SELECT count(*)::int AS profiles, count(DISTINCT template.id)::int AS templates,
                     count(*) FILTER (WHERE profile."enrollmentType" = 'est')::int AS est,
                     count(*) FILTER (WHERE profile."enrollmentType" = 'acme')::int AS acme,
                     count(*) FILTER (WHERE profile."issuerType" = 'self-signed' AND profile."caId" IS NULL)::int AS self_signed
              FROM pki_certificate_profiles profile
              JOIN pki_certificate_templates_v2 template
                ON template.id = profile."certificateTemplateId" AND template."projectId" = profile."projectId"`,
        row: { profiles: 1000, templates: 1000, est: 100, acme: 100, self_signed: 100 },
      },
      {
        name: "profiles in the project of their authority",
        sql: `SELECT count(*)::int AS elsewhere FROM pki_certificate_profiles profile
              JOIN certificate_authorities ca ON ca.id = profile."caId" WHERE ca."projectId" <> profile."projectId"`,
        row: { elsewhere: 0 },
      },
    ],
    nonsense: {
      "one policy for all": `UPDATE pki_certificate_profiles SET "certificatePolicyId" = (SELECT id FROM pki_certificate_policies ORDER BY id LIMIT 1)`,
      "another policy of the same project": `UPDATE pki_certificate_profiles profile SET "certificatePolicyId" =
        (SELECT id FROM pki_certificate_policies policy WHERE policy."projectId" = profile."projectId" ORDER BY id LIMIT 1)`,
      "policies that were not copied": `DELETE FROM pki_certificate_policies WHERE name = 'policy-7'`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
