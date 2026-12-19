import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openNightLog } from "../../src/night/log.ts";

describe("openNightLog", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightferry-log-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const at = (iso: string) => () => new Date(iso);

  it("writes one line per event: UTC to the second, role padded to 11", () => {
    const path = join(dir, "night.log");
    const log = openNightLog(path, { now: at("2026-12-22T21:04:07.912Z") });
    log("Rehearser", "event-outbox: rehearsal started");
    log("Recovery", "second event");
    expect(readFileSync(path, "utf8")).toBe(
      "2026-12-22T21:04:07Z  Rehearser   event-outbox: rehearsal started\n" +
        "2026-12-22T21:04:07Z  Recovery    second event\n",
    );
  });

  it("turns newlines in a message into spaces so an event stays on one line", () => {
    const path = join(dir, "night.log");
    openNightLog(path, { now: at("2026-12-22T21:04:07Z") })("Planner", "a\nb\r\nc\rd");
    const lines = readFileSync(path, "utf8").split("\n");
    expect(lines).toEqual(["2026-12-22T21:04:07Z  Planner     a b c d", ""]);
  });

  it("creates the parent folder and appends to an existing file without truncating it", () => {
    const path = join(dir, "deep", "er", "night.log");
    openNightLog(path, { now: at("2026-12-22T21:00:00Z") })("Planner", "first");
    openNightLog(path, { now: at("2026-12-22T21:00:01Z") })("Planner", "second");
    expect(readFileSync(path, "utf8").split("\n").filter(Boolean)).toEqual([
      "2026-12-22T21:00:00Z  Planner     first",
      "2026-12-22T21:00:01Z  Planner     second",
    ]);
  });

  it("keeps what an earlier run wrote", () => {
    const path = join(dir, "night.log");
    writeFileSync(path, "earlier line\n");
    openNightLog(path)("Planner", "later");
    expect(readFileSync(path, "utf8").startsWith("earlier line\n")).toBe(true);
  });

  it("is on disk as soon as log returns, and echoes the line when asked", () => {
    const path = join(dir, "night.log");
    const echoed: string[] = [];
    const log = openNightLog(path, { now: at("2026-12-22T21:04:07Z"), echo: (line) => echoed.push(line) });
    log("Planner", "now");
    expect(readFileSync(path, "utf8")).toBe(`${echoed[0]}\n`);
    expect(echoed).toEqual(["2026-12-22T21:04:07Z  Planner     now"]);
  });

  it("stamps with the real clock by default", () => {
    const path = join(dir, "night.log");
    openNightLog(path)("Planner", "now");
    expect(readFileSync(path, "utf8")).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ {2}Planner {5}now\n$/);
  });
});
