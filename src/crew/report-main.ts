import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { NIGHT } from "./desk.ts";
import { loadEnvFile, nightScrub, OWN_REPO } from "./main.ts";
import { logFile } from "./record.ts";
import { writeReport } from "./reporter.ts";
import { messageOf } from "./text.ts";

const USAGE = "npm run report -- --night d21";

export interface ReportSettings {
  repo?: string;
  print?: (line: string) => void;
  printError?: (line: string) => void;
}

/** Writes the Morning Report of a night again, from its files alone. Returns the exit code. */
export function main(args: readonly string[], env: NodeJS.ProcessEnv, settings: ReportSettings = {}): number {
  const { print = console.log, printError = console.error } = settings;
  try {
    const { night = "" } = parseArgs({ args: [...args], options: { night: { type: "string" } } }).values;
    if (!NIGHT.test(night)) throw new Error(`--night must be 1 to 12 of a-z and 0-9\n${USAGE}`);
    const repo = realpathSync(settings.repo ?? OWN_REPO);
    const place = { repo, night, scrub: nightScrub(repo, night, env) };
    if (!existsSync(logFile(place))) throw new Error(`there is no log of a night ${night}`);
    writeReport(place);
    print(`runs/${night}/report.md is written`);
    return 0;
  } catch (error) {
    printError(`report: ${messageOf(error)}`);
    return 1;
  }
}

const started = process.argv[1];
if (started !== undefined && existsSync(started) && realpathSync(started) === fileURLToPath(import.meta.url)) {
  loadEnvFile();
  process.exitCode = main(process.argv.slice(2), process.env);
}
