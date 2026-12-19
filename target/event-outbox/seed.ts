import { close, connect } from "../../src/rehearsal/db.ts";
import { TableName } from "./src/schema.ts";

/**
 * Fills the outbox with `rows` rows in one statement: 1 in 20 pending, the rest delivered, each with an
 * `idempotencyKey` and no `eventId`, as rows written before that column existed.
 */
export async function seed(url: string, rows: number): Promise<void> {
  if (!Number.isInteger(rows) || rows < 0) {
    throw new RangeError("rows must be a non-negative integer");
  }
  const client = await connect(url);
  try {
    await client.query(
      `INSERT INTO "${TableName.EventOutbox}"
         ("consumer", "eventType", "payload", "idempotencyKey", "occurredAt", "status", "nextRetryAt")
       SELECT
         'consumer-' || (g % 8),
         (ARRAY['secret.created', 'secret.updated', 'secret.deleted', 'certificate.issued'])[g % 4 + 1],
         jsonb_build_object(
           'projectId', md5('project-' || (g % 50)),
           'environment', (ARRAY['dev', 'staging', 'prod'])[g % 3 + 1],
           'resourceId', md5('resource-' || g),
           'actorId', md5('actor-' || (g % 200)),
           'version', g % 12 + 1
         ),
         'seed-' || g,
         NOW() - (g * INTERVAL '1 second'),
         CASE WHEN g % 20 = 0 THEN 'pending' ELSE 'delivered' END,
         NOW() - (g * INTERVAL '1 second')
       FROM generate_series(1, $1::int) AS g`,
      [rows],
    );
    await client.query(`VACUUM ANALYZE "${TableName.EventOutbox}"`);
  } finally {
    await close(client);
  }
}
