import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { certificateOrderId } from "../../target/certificate-order-id/target.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";

const ISSUED = filled(
  ...["caId", "caCertId", "certificateTemplateId", "status", "friendlyName", "commonName", "altNames", "serialNumber", "notBefore"],
  ...["notAfter", "keyUsages", "extendedKeyUsages", "projectId", "keyAlgorithm", "signatureAlgorithm", "subjectOrganization"],
  ...["subjectOrganizationalUnit", "subjectCountry", "subjectState", "subjectLocality", "subjectDomainComponents"],
  ...["fingerprintSha256", "fingerprintSha1", "isCA", "pathLength"],
);

const running = (db: Knex) => [
  on(db, "certificates").insert(ISSUED),
  on(db, "certificates")
    .where((b) => void b.where({ id: 1 }))
    .update(filled("status", "revokedAt", "revocationReason")),
];

describe("certificate-order-id", () => {
  const { prepare, cleanUp, checks } = sliceChecks(certificateOrderId, {
    rows: 1000,
    oldQueries: running,
    newQueries: (db) => [
      ...running(db),
      on(db, "certificates").where({ id: 1 }).update(filled("orderId")),
      on(db, "certificates").where({ id: 1 }).update(filled("renewedByCertificateId")),
    ],
    shapes: [
      {
        name: "chains of renewals and pairs renewed from the same certificate",
        sql: `SELECT count(*)::int AS certificates,
                     count(*) FILTER (WHERE original."renewedFromCertificateId" IS NOT NULL)::int AS second_renewals,
                     (SELECT count(*)::int FROM (SELECT 1 FROM certificates WHERE "renewedFromCertificateId" IS NOT NULL
                        GROUP BY "renewedFromCertificateId" HAVING count(*) = 2) AS pairs) AS pairs,
                     count(*) FILTER (WHERE c."renewedByCertificateId" IS NOT NULL)::int AS renewed
              FROM certificates c LEFT JOIN certificates original ON original.id = c."renewedFromCertificateId"`,
        row: { certificates: 1000, second_renewals: 100, pairs: 100, renewed: 300 },
      },
    ],
    nonsense: {
      "a new order for every certificate": `UPDATE certificates SET "orderId" = gen_random_uuid()`,
      "one order for all": `UPDATE certificates SET "orderId" = '00000000-0000-0000-0000-000000000000'`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
