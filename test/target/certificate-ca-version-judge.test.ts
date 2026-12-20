import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { judgeMigration, type JudgeOptions } from "../../src/judge/judge.ts";
import { certificateCaVersion } from "../../target/certificate-ca-version/target.ts";
import { databasesNamed, fixture, removeFixture, REPOSITORY } from "../judge/support.ts";
import { adminUrl, dropDatabase, PREFIX } from "./support.ts";

/** Every database that starts like this is dropped, so no other test may use it. */
const DATABASES = `${PREFIX}load_`;
const ORIGINAL = "ca-version-original";
const LIMIT_MS = 120_000;

const judge = (extra: Pick<JudgeOptions, "root" | "sha" | "original">) =>
  judgeMigration({
    target: certificateCaVersion,
    adminUrl: adminUrl(),
    rows: 1000,
    runs: 1,
    baselineMs: 500,
    overlapMs: 1000,
    prefix: DATABASES,
    ...extra,
  });

const cleanUp = async (): Promise<void> => {
  removeFixture(ORIGINAL);
  for (const name of await databasesNamed(DATABASES)) await dropDatabase(name);
};

describe("certificate-ca-version under load", () => {
  beforeAll(cleanUp);
  afterAll(cleanUp);

  it("delivers what the original does while both releases write", { timeout: LIMIT_MS }, async () => {
    const original = await judge(fixture(ORIGINAL));
    const rewritten = await judge({ root: REPOSITORY, sha: "rewrite0", original });
    expect(rewritten.reasons).toEqual([]);
    expect(rewritten.verdict).toBe("safe");
  });
});
