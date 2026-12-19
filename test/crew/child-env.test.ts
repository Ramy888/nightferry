import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { withoutSecrets } from "../../src/crew/child-env.ts";
import { run } from "../../src/crew/process.ts";

const SECRETS = ["NVIDIA_API_KEY", "SONAR_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "SOME_OTHER_KEY", "lower_secret"];

describe("withoutSecrets", () => {
  it("keeps every secret from a real child process, and passes the rest on", async () => {
    for (const name of SECRETS) process.env[name] = "hush";
    process.env["NIGHTFERRY_CHILD_PROBE"] = "seen";
    try {
      const { stdout } = await run(process.execPath, ["-p", "JSON.stringify(process.env)"], {
        cwd: tmpdir(),
        env: withoutSecrets(),
        timeoutMs: 10_000,
      });
      const seen = JSON.parse(stdout) as Record<string, string>;
      expect(Object.keys(seen).filter((name) => SECRETS.includes(name))).toEqual([]);
      expect(stdout).not.toContain("hush");
      expect(seen["NIGHTFERRY_CHILD_PROBE"]).toBe("seen");
    } finally {
      for (const name of [...SECRETS, "NIGHTFERRY_CHILD_PROBE"]) delete process.env[name];
    }
  });

  it("can leave the names a program needs", () => {
    const env = withoutSecrets({ GH_TOKEN: "a", NVIDIA_API_KEY: "b", PATH: "/bin" }, ["GH_TOKEN"]);
    expect(Object.keys(env)).toEqual(["NVIDIA_API_KEY"]);
    expect(env["NVIDIA_API_KEY"]).toBeUndefined();
  });
});
