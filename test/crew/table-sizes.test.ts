import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { tableSizes } from "../../src/crew/table-sizes.ts";
import { eventOutbox } from "../../target/event-outbox/target.ts";
import { adminUrl, dropDatabases } from "../judge/support.ts";

const PREFIX = "nf_test_judge_sizes_";
const root = fileURLToPath(new URL("../../", import.meta.url));

beforeAll(() => dropDatabases(PREFIX));
afterAll(() => dropDatabases(PREFIX));

it("counts the rows of the copy that will be rehearsed on", async () => {
  expect(await tableSizes({ adminUrl: adminUrl(), root, target: eventOutbox, rows: 1000, prefix: PREFIX })).toEqual({ event_outbox: 1000 });
});
