import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateTo } from "../../target/event-outbox/migrate.ts";
import { seed } from "../../target/event-outbox/seed.ts";
import { dropTargetDatabase, freshDatabase, MIGRATIONS, withClient } from "./support.ts";

const DATABASE = "nf_test_target_seed";
let url: string;

beforeAll(async () => {
  url = await freshDatabase(DATABASE);
  await migrateTo(url, MIGRATIONS.second);
});

afterAll(() => dropTargetDatabase(DATABASE));

describe("seed", () => {
  it("fills the outbox with 1,000 rows of the promised shape and analyzes it", async () => {
    await seed(url, 1000);

    const { rows } = await withClient(url, (c) =>
      c.query<Record<string, string | number | boolean>>(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE status = 'pending')::int AS pending,
                count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
                count(*) FILTER (WHERE "idempotencyKey" IS NOT NULL)::int AS keyed,
                count(DISTINCT "idempotencyKey")::int AS distinct_keys,
                count(*) FILTER (WHERE "eventId" IS NULL)::int AS without_event_id,
                count(*) FILTER (WHERE jsonb_typeof(payload) = 'object'
                                   AND payload ?& ARRAY['projectId', 'environment', 'resourceId'])::int AS payloads,
                (SELECT reltuples::int FROM pg_class WHERE relname = 'event_outbox') AS analyzed
         FROM event_outbox`,
      ),
    );

    expect(rows[0]).toEqual({
      total: 1000,
      pending: 50,
      delivered: 950,
      keyed: 1000,
      distinct_keys: 1000,
      without_event_id: 1000,
      payloads: 1000,
      analyzed: 1000,
    });
  });

  it.each([-1, 1.5, Number.NaN])("rejects %s rows", async (rows) => {
    await expect(seed(url, rows)).rejects.toThrow(RangeError);
  });
});
