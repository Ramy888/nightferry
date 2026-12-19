import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const typescriptFilesUnder = (folder: string): string[] =>
  readdirSync(join(root, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));

const importAll = `
const failures = [];
for (const url of process.argv.slice(1)) {
  try {
    await import(url);
  } catch (error) {
    failures.push(url + ": " + (error instanceof Error ? error.message : String(error)));
  }
}
process.stdout.write(JSON.stringify(failures));
`;

describe("plain Node", () => {
  it("imports every source and target file without error", async () => {
    const files = [...typescriptFilesUnder("src"), ...typescriptFilesUnder("target")];
    expect(files.length).toBeGreaterThan(0);

    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "--eval", importAll, ...files.map((file) => pathToFileURL(file).href)],
      { cwd: root },
    );

    expect(JSON.parse(stdout) as string[]).toEqual([]);
  });
});
