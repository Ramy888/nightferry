import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rehearse } from "../../src/rehearsal/rehearse.ts";
import { migrateTo } from "../../target/certificates/migrate.ts";
import { seed } from "../../target/certificates/seed.ts";
import { certificateWriters } from "../../target/certificates/writers.ts";
import {
  adminUrl,
  byCode,
  CERT_MIGRATIONS,
  CERT_OUTCOME_AFTER_AUTO_RENEWAL,
  dropTargetDatabase,
  freshDatabase,
} from "./support.ts";

const TEMPLATE = "nf_test_cert_rehearse_tpl";
const COPY = "nf_test_cert_rehearse_copy";

beforeAll(async () => {
  const url = await freshDatabase(TEMPLATE);
  await migrateTo(url, CERT_MIGRATIONS.base);
  await seed(url, 2000);
});

afterAll(async () => {
  await dropTargetDatabase(COPY);
  await dropTargetDatabase(TEMPLATE);
});

describe("rehearse the certificates", () => {
  it("rehearses the upstream migration on 2,000 seeded rows and reports the errors the writers recorded", async () => {
    const result = await rehearse({
      adminUrl: adminUrl(),
      template: TEMPLATE,
      copyName: COPY,
      writers: certificateWriters,
      migrate: (url) => migrateTo(url, CERT_MIGRATIONS.autoRenewal),
      baselineMs: 300,
    });

    expect(result.outcome).toEqual({ status: "completed" });
    expect(Object.keys(result.writers).sort(byCode)).toEqual(certificateWriters.map((w) => w.name).sort(byCode));
    for (const stats of Object.values(result.writers)) {
      expect(stats.attempts).toBeGreaterThan(0);
    }

    const failing = Object.entries(CERT_OUTCOME_AFTER_AUTO_RENEWAL).filter(([, code]) => code !== null);
    expect(Object.keys(result.writerErrors).sort(byCode)).toEqual(failing.map(([name]) => name).sort(byCode));
    for (const [name, code] of failing) {
      expect(Object.keys(result.writerErrors[name]!)).toEqual([code]);
    }
  });
});
