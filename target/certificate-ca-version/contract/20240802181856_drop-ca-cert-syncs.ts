import type { Knex } from "knex";

import { briefly } from "../../certificates/online.ts";
import { createSync, dropSyncs, FILLS, fill, SYNCS } from "../online.ts";

// A person signs and runs it, once no running release writes an authority's certificate without its version and key, or
// a certificate without the certificate of its authority: from then on such a write fails with 23502.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  await dropSyncs(knex);
}

// Brings the triggers back first, so that no row written during the fill is missed.
export async function down(knex: Knex): Promise<void> {
  for (const sync of SYNCS) await briefly(knex, (trx) => createSync(trx, sync));
  for (const column of FILLS) await fill(knex, column);
}
