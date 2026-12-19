import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dropDatabase, seedDatabase, type Seeded } from "../../src/plug/database.ts";
import { plugNight, type PlugNightOptions } from "../../src/plug/night.ts";
import { adminUrl, asAdmin, urlFor, withClient } from "../rehearsal/support.ts";

const DATABASE = "nf_plug_test_night";
const url = urlFor(DATABASE);
let folder: string;
let seeded: Seeded;
let lines: string[];

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "nightferry-plug-"));
  lines = [];
  seeded = await asAdmin((admin) => seedDatabase(admin, adminUrl(), DATABASE, 100));
});
afterEach(async () => {
  rmSync(folder, { recursive: true, force: true });
  await asAdmin((admin) => dropDatabase(admin, DATABASE));
});

const night = (more: Partial<PlugNightOptions> = {}) =>
  plugNight({
    url,
    night: 1,
    batchSize: seeded.batchSize,
    pauseMs: 0,
    folder,
    log: (role, message) => lines.push(`${role}: ${message}`),
    ...more,
  });

describe("the night of the plug test", () => {
  it("fills every row, logs each batch with its range, and records only the writes of the backfill", async () => {
    expect(seeded).toEqual({ rows: 100, missing: 75, batchSize: 10, gateBatch: 4 });
    await withClient(url, (client) => client.query(`UPDATE event_outbox SET status = 'failed' WHERE id <= 20`));

    expect(await night()).toBe(true);

    expect(lines.filter((line) => line.startsWith("Backfiller: batch"))).toHaveLength(10);
    expect(lines).toContainEqual(expect.stringMatching(/^Backfiller: batch 2: ids 11 to 20, \d+ rows filled$/));
    const { rows } = await withClient(url, (client) =>
      client.query(
        `SELECT (SELECT count(*)::int FROM event_outbox WHERE "eventId" IS NULL) AS missing,
                (SELECT count(*)::int FROM plug_writes) AS writes,
                (SELECT count(*)::int FROM plug_batches) AS batches`,
      ),
    );
    expect(rows).toEqual([{ missing: 0, writes: 75, batches: 10 }]);
  });

  it("is not done when the backfill fails, and says why", async () => {
    const failing = async () => {
      throw new Error("disk full");
    };
    expect(await night({ backfill: failing })).toBe(false);
    expect(lines).toContain("Backfiller: backfill failed: disk full");
  });

  it("is not done when the backfill claims success and did nothing", async () => {
    const idle = async () => ({ batches: 0, rows: 0, resumedFromBatch: 0, alreadyFinished: true });
    expect(await night({ backfill: idle })).toBe(false);
  });
});
