import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openNightLog } from "../../src/night/log.ts";
import { runNight } from "../../src/night/night.ts";
import { openRig, unit } from "./support.ts";

// Usage: node child.ts <folder> <unit/stage the tool hangs in while <folder>/hang exists> [max attempts]
const [dir, hangOn, maxAttempts] = process.argv.slice(2) as [string, string, string | undefined];

const rig = await openRig(dir, { hangOn });
const results = await runNight({
  units: [unit("unit-1"), unit("unit-2")],
  stages: rig.stages,
  controller: rig.controller,
  store: rig.store,
  log: openNightLog(join(dir, "night.log")),
  recoverStaleAfterMs: 300,
  ...(maxAttempts ? { maxAttempts: Number(maxAttempts) } : {}),
});
writeFileSync(join(dir, "results.json"), JSON.stringify(results));
rig.close();
