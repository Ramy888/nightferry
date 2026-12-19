import { describe, expect, it } from "vitest";
import { createScrub } from "../../src/crew/scrub.ts";

const scrub = createScrub({
  roots: { "<repo>": "/Users/someone/app", "<worktrees>": "/Users/someone/app/.nightferry/worktrees" },
  env: {
    SONAR_TOKEN: "sonar-123456",
    NIGHTFERRY_DATABASE_URL: "postgres://captain:hunter22@db.internal.test:5433/postgres",
    HARMLESS: "certificates",
  },
  hostname: "captains-mac.local",
});

describe("createScrub", () => {
  it.each([
    ["the longest known folder first", "at /Users/someone/app/.nightferry/worktrees/u/a.ts:3", "at <worktrees>/u/a.ts:3"],
    ["a known folder", "/Users/someone/app/src/a.ts", "<repo>/src/a.ts"],
    ["any other absolute path", "see file:///private/var/folders/x/y.ts and /home/me/z", "see file://<path> and <path>"],
    ["a secret's value", "sent sonar-123456 along", "sent <SONAR_TOKEN> along"],
    ["a database url", "postgres://captain:hunter22@db.internal.test:5433/postgres refused", "<NIGHTFERRY_DATABASE_URL> refused"],
    ["another url with a password", "postgres://a:b@elsewhere/db?x=1 refused", "<url> refused"],
    ["the database's host and password", "getaddrinfo ENOTFOUND db.internal.test for hunter22", "getaddrinfo ENOTFOUND <host> for <password>"],
    ["this computer's name, long or short", "on captains-mac.local or captains-mac", "on <host> or <host>"],
  ])("replaces %s", (_what, text, expected) => {
    expect(scrub(text)).toBe(expected);
  });

  it("leaves relative paths and ordinary text alone", () => {
    const text = "target/certificates/migrations/a.ts and src/home/x.ts, ../var/y, 3/4 certificates";
    expect(scrub(text)).toBe(text);
  });

  it("reaches every text inside a value", () => {
    expect(scrub({ a: ["/home/me/z", 3, null], b: { c: "sonar-123456" }, d: true })).toEqual({
      a: ["<path>", 3, null],
      b: { c: "<SONAR_TOKEN>" },
      d: true,
    });
  });
});
