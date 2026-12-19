import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openNightLog } from "../../src/night/log.ts";
import { runNight } from "../../src/night/night.ts";
import { openRig, roundStages, unit } from "./support.ts";

// Usage: node rounds-child.ts <folder>
// The rehearsal sends every unit back once. While <folder>/hang exists, unit-1 stops in round 2 before the rewrite is looked at.
const [dir] = process.argv.slice(2) as [string];

const rig = await openRig(dir);
const stages = roundStages(
  rig,
  (_unit, round) =>
    round < 2
      ? { state: "back", to: "rewrite", reason: "the rehearsal found a lock" }
      : { state: "done", evidence: "the rehearsal passed" },
  async (unitId, round) => {
    if (unitId !== "unit-1" || round !== 2 || !existsSync(join(dir, "hang"))) return;
    writeFileSync(join(dir, "marker"), "in round 2");
    await new Promise(() => setInterval(() => {}, 60_000));
  },
);
const results = await runNight({
  units: [unit("unit-1"), unit("unit-2")],
  stages,
  controller: rig.controller,
  store: rig.store,
  log: openNightLog(join(dir, "night.log")),
  recoverStaleAfterMs: 300,
});
writeFileSync(join(dir, "results.json"), JSON.stringify(results));
rig.close();
