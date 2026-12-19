import { runBackfill } from "../../src/backfill/backfill.ts";

// Usage: node child.ts <database url> <plan json> <pause ms>
const [url, planJson, pauseMs] = process.argv.slice(2);

const result = await runBackfill({
  url: url!,
  plan: JSON.parse(planJson!),
  pauseMs: Number(pauseMs),
  onBatch: ({ batch }) => {
    process.stdout.write(`batch ${batch}\n`);
  },
});
process.stdout.write(`done ${JSON.stringify(result)}\n`);
