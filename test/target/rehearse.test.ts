import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rehearse } from "../../src/rehearsal/rehearse.ts";
import { migrateTo } from "../../target/event-outbox/migrate.ts";
import { seed } from "../../target/event-outbox/seed.ts";
import { outboxWriters } from "../../target/event-outbox/writers.ts";
import { adminUrl, byCode, dropTargetDatabase, freshDatabase, MIGRATIONS } from "./support.ts";

const TEMPLATE = "nf_test_target_rehearse_tpl";
const COPY = "nf_test_target_rehearse_copy";

beforeAll(async () => {
  const url = await freshDatabase(TEMPLATE);
  await migrateTo(url, MIGRATIONS.second);
  await seed(url, 2000);
});

afterAll(async () => {
  await dropTargetDatabase(COPY);
  await dropTargetDatabase(TEMPLATE);
});

describe("rehearse the event outbox", () => {
  it("rehearses the migrations after the second on 2,000 seeded rows and counts every writer", async () => {
    const result = await rehearse({
      adminUrl: adminUrl(),
      template: TEMPLATE,
      copyName: COPY,
      writers: outboxWriters,
      migrate: (url) => migrateTo(url, "latest"),
      baselineMs: 300,
    });

    expect(result.outcome).toEqual({ status: "completed" });
    expect(result.writerErrors).toEqual({});
    expect(result.rewrittenTables).toEqual([]);
    expect(Object.keys(result.writers).sort(byCode)).toEqual(outboxWriters.map((w) => w.name).sort(byCode));
    for (const stats of Object.values(result.writers)) {
      expect(stats.attempts).toBeGreaterThan(0);
    }
  });
});
