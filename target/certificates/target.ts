import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { CONFIG_POOL, idSql } from "./ids.ts";
import { seed } from "./seed.ts";
import { TableName } from "./src/schema.ts";
import { certificateWriters, nextCertificateWriters } from "./writers.ts";

export const certificates: Target = {
  name: "certificates",
  migrations: "target/certificates/migrations",
  before: "20251020000000_base",
  migration: "20251021112356_add-certificate-auto-renewal",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters: certificateWriters,
  newWriters: nextCertificateWriters,
  agree: [
    {
      name: "autoRenewDays equals renewBeforeDays in every API config",
      sql: `SELECT count(*)::int AS n FROM "${TableName.PkiApiEnrollmentConfig}" WHERE "autoRenewDays" IS DISTINCT FROM "renewBeforeDays"`,
    },
    {
      // Emptying both columns would make them agree too. The writers never touch configs past the pool, so those
      // must still hold what `seed.ts` gave them.
      name: "every API config no writer touched keeps the renewal days it had",
      sql: `SELECT count(*)::int AS n
            FROM generate_series(${CONFIG_POOL + 2}, ${DEFAULT_ROWS / 100}, 2) AS g
            JOIN "${TableName.PkiApiEnrollmentConfig}" AS c ON c."id" = ${idSql("config", "g")}
            WHERE c."renewBeforeDays" IS DISTINCT FROM (ARRAY[7, 14, 30, 60])[g / 2 % 4 + 1]`,
    },
  ],
};
