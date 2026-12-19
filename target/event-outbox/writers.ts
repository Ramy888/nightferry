import { randomUUID } from "node:crypto";

import type { WriteStatement } from "../../src/rehearsal/writers.ts";

export const WRITER_CONSUMER = "relay";

const BATCH_SIZE = 10;

// What OutboxEntryStore.insert, claimBatch and saveSettled send, with the values bound per attempt.
export const outboxWriters: WriteStatement[] = [
  {
    name: "insert",
    sql: `insert into "event_outbox" ("consumer", "eventId", "eventType", "occurredAt", "payload") values ($1, $2, $3, $4, $5) on conflict ("consumer", "eventId") do nothing`,
    params: (n) => [
      WRITER_CONSUMER,
      randomUUID(),
      "rehearsal.resource.happened",
      new Date(),
      JSON.stringify({ attempt: n }),
    ],
  },
  {
    name: "claim",
    sql: `update "event_outbox" set "status" = $1, "lockedAt" = CURRENT_TIMESTAMP, "lockToken" = $2, "eventId" = COALESCE("eventId", gen_random_uuid()) where "id" in (select "id" from "event_outbox" where "consumer" = $3 and "status" in ($4, $5) and "nextRetryAt" <= CURRENT_TIMESTAMP order by "id" asc limit $6 for update skip locked) returning *`,
    params: () => [
      "processing",
      randomUUID(),
      WRITER_CONSUMER,
      "pending",
      "retry",
      BATCH_SIZE,
    ],
  },
  {
    name: "settle",
    sql: `update "event_outbox" set "status" = $1, "lastError" = $2, "attempts" = $3, "lockedAt" = $4, "lockToken" = $5 where "id" = (select "id" from "event_outbox" where "consumer" = $6 and "status" = $7 order by "id" asc limit 1 for update skip locked) and "status" = $7 and "lockToken" is not null`,
    params: () => ["delivered", null, 0, null, null, WRITER_CONSUMER, "processing"],
  },
];
