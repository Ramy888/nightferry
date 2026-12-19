import { runBackfill } from "../../src/backfill/backfill.ts";
import { withClient } from "../../src/plug/database.ts";
import { runNightCommand } from "../../src/plug/night.ts";

// A night whose backfill forgets its progress whenever it starts. With FORGETFUL_REWRITES it also fills seeded rows that are filled.
await runNightCommand({
  backfill: async (options) => {
    await withClient(options.url, (client) => client.query("DELETE FROM nightferry_backfill"));
    const where = process.env.FORGETFUL_REWRITES ? `id % 4 <> 0 AND "idempotencyKey" IS NOT NULL` : options.plan.where;
    return runBackfill({ ...options, plan: { ...options.plan, where } });
  },
});
