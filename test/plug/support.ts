import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { adminUrl } from "../rehearsal/support.ts";

export const FORGETFUL_NIGHT = fileURLToPath(new URL("./forgetful-night.ts", import.meta.url));
const MAIN = fileURLToPath(new URL("../../src/plug/main.ts", import.meta.url));

export interface Finished {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the command as a person would, with `cwd` as the folder its `runs/plug` goes to. */
export function plugTest(
  cwd: string,
  args: string[],
  options: { url?: string; onOutput?: (stdout: string) => void } = {},
): Promise<Finished> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, ...args], {
      cwd,
      env: { ...process.env, NIGHTFERRY_DATABASE_URL: options.url ?? adminUrl() },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      options.onOutput?.(stdout);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}
