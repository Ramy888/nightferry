import { runBackfill } from "../../src/backfill/backfill.ts";

// Usage: node child.ts <database url> <plan json> <batch to hold after until killed, 0 for none>
const [url, planJson, holdAfter] = process.argv.slice(2);

const result = await runBackfill({
  url: url!,
  plan: JSON.parse(planJson!),
  onBatch: async ({ batch }) => {
    process.stdout.write(`batch ${batch}\n`);
    if (batch === Number(holdAfter)) await new Promise(() => {});
  },
});
process.stdout.write(`done ${JSON.stringify(result)}\n`);
