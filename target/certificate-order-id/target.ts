import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { seed } from "./seed.ts";
import { newWriters, oldWriters } from "./writers.ts";

// Upstream lets the first renewal of a certificate join its order; every later one starts an order of its own.
const RANKED = `
  WITH ranked AS (
    SELECT "id", "orderId", "renewedFromCertificateId",
           ROW_NUMBER() OVER (PARTITION BY "renewedFromCertificateId" ORDER BY "createdAt", "id") AS sibling_rank
    FROM "certificates"
  )`;

export const certificateOrderId: Target = {
  name: "certificate-order-id",
  migrations: "target/certificate-order-id/migrations",
  before: "20260824000000_base",
  migration: "20260824173418_add-certificate-order-id",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters,
  newWriters,
  agree: [
    { name: "every certificate has an order", sql: `SELECT count(*)::int AS n FROM "certificates" WHERE "orderId" IS NULL` },
    {
      name: "the first renewal of a certificate shares its order",
      sql: `${RANKED}
            SELECT count(*)::int AS n
            FROM ranked
            JOIN "certificates" AS original ON original."id" = ranked."renewedFromCertificateId"
            WHERE ranked.sibling_rank = 1 AND ranked."orderId" IS DISTINCT FROM original."orderId"`,
    },
    {
      name: "certificates that are not renewals of each other have different orders",
      sql: `${RANKED}
            SELECT (count("orderId") - count(DISTINCT "orderId"))::int AS n
            FROM ranked
            WHERE "renewedFromCertificateId" IS NULL OR sibling_rank > 1`,
    },
  ],
};
