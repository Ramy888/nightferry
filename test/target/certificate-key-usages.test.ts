import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { certificateKeyUsages } from "../../target/certificate-key-usages/target.ts";
import { EARLY_COLUMNS, insert, revoke, updateById } from "./certificate-queries.ts";
import { sliceChecks } from "./slice-contract.ts";

const TEMPLATE = ["caId", "pkiCollectionId", "commonName", "subjectAlternativeName", "name", "ttl"];
const ISSUED = [...EARLY_COLUMNS, "caId", "caCertId", "certificateTemplateId"];

const queries = (db: Knex, templateUsages: string[], certificateUsages: string[]) => [
  insert(db, "certificate_templates", [...TEMPLATE, ...templateUsages]),
  updateById(db, "certificate_templates", [...TEMPLATE, ...templateUsages]),
  insert(db, "certificates", [...ISSUED, ...certificateUsages]),
  revoke(db),
];

describe("certificate-key-usages", () => {
  const { prepare, cleanUp, checks } = sliceChecks(certificateKeyUsages, {
    rows: 1000,
    oldQueries: (db) => queries(db, [], []),
    newQueries: (db) => queries(db, ["keyUsages"], ["keyUsages", "extendedKeyUsages"]),
    shapes: [
      {
        name: "certificates with and without a template, which is one of their authority",
        sql: `SELECT count(*)::int AS certificates, count(template.id)::int AS with_template, count(DISTINCT template.id)::int AS templates,
                     count(*) FILTER (WHERE template."caId" <> c."caId")::int AS of_another_authority
              FROM certificates c LEFT JOIN certificate_templates template ON template.id = c."certificateTemplateId"`,
        row: { certificates: 1000, with_template: 750, templates: 150, of_another_authority: 0 },
      },
      {
        name: "templates with and without a collection",
        sql: `SELECT count(*)::int AS templates, count("pkiCollectionId")::int AS in_a_collection FROM certificate_templates`,
        row: { templates: 200, in_a_collection: 66 },
      },
    ],
    nonsense: {
      "certificates without key usages": `UPDATE certificates SET "keyUsages" = '{}'`,
      "one certificate that was passed over": `UPDATE certificates SET "extendedKeyUsages" = NULL WHERE "commonName" = 'api-1000.example.com'`,
      "templates with invented extended key usages": `UPDATE certificate_templates SET "extendedKeyUsages" = ARRAY['serverAuth']`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
