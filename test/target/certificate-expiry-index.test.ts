import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { certificateExpiryIndex } from "../../target/certificate-expiry-index/target.ts";
import { IMPORTED_COLUMNS, insert, revoke } from "./certificate-queries.ts";
import { sliceChecks } from "./slice-contract.ts";

const queries = (db: Knex) => [insert(db, "certificates", IMPORTED_COLUMNS), revoke(db)];

describe("certificate-expiry-index", () => {
  const { prepare, cleanUp, checks } = sliceChecks(certificateExpiryIndex, {
    rows: 1000,
    oldQueries: queries,
    newQueries: queries,
    shapes: [
      {
        name: "certificates that have expired and certificates that have not",
        sql: `SELECT count(*)::int AS certificates, count(*) FILTER (WHERE "notAfter" < now())::int AS expired FROM certificates`,
        row: { certificates: 1000, expired: 206 },
      },
    ],
    nonsense: {
      "an index whose build failed": `UPDATE pg_index SET indisvalid = false WHERE indrelid = 'certificates'::regclass AND NOT indisprimary`,
      "expired certificates that were cleaned up": `DELETE FROM certificates WHERE "notAfter" < now()`,
      "settings that nobody chose": `INSERT INTO certificate_cleanup_configs ("projectId") SELECT id FROM projects`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
