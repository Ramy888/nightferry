import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { certificateRequestIndex } from "../../target/certificate-request-index/target.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";

const REQUESTS = "certificate_requests";
const CREATED = filled(
  ...["status", "projectId", "profileId", "caId", "commonName", "keyUsages", "extendedKeyUsages", "notBefore", "notAfter"],
  ...["keyAlgorithm", "signatureAlgorithm", "ttl", "enrollmentType", "altNames", "createdAt"],
);

const queries = (db: Knex) => [
  on(db, REQUESTS).insert(CREATED),
  on(db, REQUESTS).where({ id: 1 }).whereIn("status", [1, 2, 3]).update(filled("certificateId", "status", "pendingMessage")),
  on(db, "certificates")
    .where((b) => void b.where({ id: 1 }))
    .update(filled("status", "revokedAt", "revocationReason")),
];

const failedBuild = (table: string) =>
  `UPDATE pg_index SET indisvalid = false WHERE indrelid = '${table}'::regclass AND NOT indisprimary`;

describe("certificate-request-index", () => {
  const { prepare, cleanUp, checks } = sliceChecks(certificateRequestIndex, {
    rows: 1000,
    oldQueries: queries,
    newQueries: queries,
    shapes: [
      {
        name: "requests, most of them with the certificate they led to",
        sql: `SELECT count(*)::int AS requests, count(c.id)::int AS issued, count(*) FILTER (WHERE r.status = 'pending')::int AS pending,
                     count(r."profileId")::int AS with_profile, count(r."applicationId")::int AS with_application,
                     (SELECT count(*)::int FROM certificates) AS certificates,
                     count(*) FILTER (WHERE c."projectId" <> r."projectId" OR c."caId" <> r."caId")::int AS mismatched
              FROM certificate_requests r LEFT JOIN certificates c ON c.id = r."certificateId"`,
        row: { requests: 1000, issued: 800, pending: 100, with_profile: 750, with_application: 200, certificates: 1000, mismatched: 0 },
      },
    ],
    nonsense: {
      "an index on the requests whose build failed": failedBuild(REQUESTS),
      "an index on the certificates whose build failed": failedBuild("certificates"),
      "requests with certificates that do not exist": `UPDATE certificate_requests SET "certificateId" = gen_random_uuid() WHERE status = 'issued'`,
      "pending requests taken for issued": `UPDATE certificate_requests SET status = 'issued' WHERE status = 'pending'`,
      "deleted requests": `DELETE FROM certificate_requests WHERE status = 'failed'`,
      "deleted certificates": `DELETE FROM certificates WHERE status = 'revoked'`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
