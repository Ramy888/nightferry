import { readFileSync } from "node:fs";
import { runWorld } from "./night-rig.ts";
import type { World } from "./night-rig.ts";

// Run by the tests as a separate process that they kill while Tirion works.
const [file = ""] = process.argv.slice(2);
process.exitCode = await runWorld(JSON.parse(readFileSync(file, "utf8")) as World, [], {});
