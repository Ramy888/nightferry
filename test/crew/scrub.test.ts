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

  it.each([
    ["several on one line", "postgres://a:b@one/db, then mysql://c:d@two/db refused", "<url> then <url> refused"],
    ["two that touch", "postgres://a:b@one/db,mysql://c:d@two/db refused", "<url> refused"],
    ["one after a url without a login", "https://example.test/x then postgres://a:b@one", "https://example.test/x then <url>"],
    ["a password with @", "postgres://a:p@ss@one/db refused", "<url> refused"],
    ["a password with :", "postgres://a:p:ss@one/db refused", "<url> refused"],
    ["a password with %40", "postgres://a:p%40ss@one/db refused", "<url> refused"],
    ["a password with a quote", "postgres://a:it's@one/db refused", "<url> refused"],
    ["a user without a password", "https://token@one/r.git refused", "<url> refused"],
    ["an upper-case scheme", "POSTGRES://a:b@one/db refused", "<url> refused"],
    ["a scheme with digits and signs", "s3://a:b@one and postgresql+ssh://a:b@two", "<url> and <url>"],
    ["double quotes", '{"url":"postgres://a:b@one/db","n":1}', '{"url":"<url>","n":1}'],
    ["single quotes", "'postgres://a:b@one/db' refused", "'<url>' refused"],
    ["backticks", "`postgres://a:b@one/db` refused", "`<url>` refused"],
    ["round brackets", "(postgres://a:b@one/db) refused", "(<url>) refused"],
    ["square brackets", "[postgres://a:b@one/db refused]", "[<url> refused]"],
    ["an IPv6 host", "postgres://a:b@[fe80::1]:5432/db refused", "<url> refused"],
    ["lines", "postgres://a:b@one\npostgres://a:b@two\n", "<url>\n<url>\n"],
  ])("finds a url with a login: %s", (_what, text, expected) => {
    expect(scrub(text)).toBe(expected);
  });

  it.each([
    "https://example.test/@scope/package",
    "https://example.test and someone@example.test",
    "://a:b@one",
    "postgres://@one",
    "postgres://a:b@",
  ])("leaves what is no url with a login alone: %s", (text) => {
    expect(scrub(text)).toBe(text);
  });

  it.each(["a", "a://a", "://", "a@"])("stays fast on 200,000 characters of %s", (piece) => {
    const text = piece.repeat(Math.ceil(200_000 / piece.length));
    const start = performance.now();
    expect(scrub(text)).toBe(text);
    expect(performance.now() - start).toBeLessThan(1000);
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
