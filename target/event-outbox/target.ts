import { DEFAULT_ROWS, type Target } from "../../src/judge/target.ts";
import { seed } from "./seed.ts";
import { TableName } from "./src/schema.ts";
import { outboxWriters } from "./writers.ts";

export const eventOutbox: Target = {
  name: "event-outbox",
  migrations: "target/event-outbox/migrations",
  before: "20261019120000_event-outbox-event-id",
  migration: "20261119230000_event-outbox-require-event-id",
  seed,
  rows: DEFAULT_ROWS,
  oldWriters: outboxWriters,
  newWriters: outboxWriters,
  agree: [
    {
      name: "every outbox row has an eventId",
      sql: `SELECT count(*)::int AS n FROM "${TableName.EventOutbox}" WHERE "eventId" IS NULL`,
    },
  ],
};
