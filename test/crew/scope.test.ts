import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lockedFiles, mayChange } from "../../src/crew/scope.ts";
import { certificates } from "../../target/certificates/target.ts";
import { cleanUp, tempDir } from "./support.ts";

afterEach(cleanUp);

describe("mayChange", () => {
  it.each([
    "target/certificates/migrations/20251021112356_add-certificate-auto-renewal.ts",
    "target/certificates/migrations/20251022000000_more.ts",
    "target/certificates/contract/20260101000000_drop.ts",
    "target/certificates/src/schema.ts",
    "target/certificates/README.md",
    "test/target/certificates-dal.test.ts",
  ])("allows %s", (file) => expect(mayChange(file, certificates)).toBe(true));

  it.each([
    "target/certificates/target.ts",
    "target/certificates/Writers.ts",
    "target/certificates/seed.ts",
    "target/certificates/ids.ts",
    "target/certificates/migrations/20251020000000_base.ts",
    "target/certificates/migrations/20200101000000_earlier.ts",
    "target/certificates/package.json",
    "target/event-outbox/src/schema.ts",
    "target/targets.ts",
    "src/judge/decide.ts",
    "test/judge/decide.test.ts",
    "package.json",
  ])("refuses %s", (file) => expect(mayChange(file, certificates)).toBe(false));
});

it("locks the judge's files and the migrations that already ran", () => {
  const root = tempDir();
  const folder = join(root, certificates.migrations);
  mkdirSync(folder, { recursive: true });
  for (const name of [certificates.before, certificates.migration]) writeFileSync(join(folder, `${name}.ts`), "");
  expect(lockedFiles(certificates, root)).toEqual([
    ...["target", "writers", "seed", "ids"].map((name) => `target/certificates/${name}.ts`),
    `${certificates.migrations}/${certificates.before}.ts`,
  ]);
});
