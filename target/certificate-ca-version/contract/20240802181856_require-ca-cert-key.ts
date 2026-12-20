import type { Knex } from "knex";

import { briefly } from "../../certificates/online.ts";
import { CertificateTableName as TableName } from "../../certificate-slice.ts";
import { allowNull, createSync, dropSyncs, FILLS, fill, requireValues, SYNCS } from "../online.ts";

// A person signs and runs it, once no running release writes an authority's certificate without its version and key, or
// a certificate without the certificate of its authority: from then on such a write fails.
export const config = { transaction: false };

export async function up(knex: Knex): Promise<void> {
  await requireValues(knex, TableName.CertificateAuthorityCert, "caSecretId");
  await dropSyncs(knex);
}

// Brings the triggers back first, so that no row written during the fill is missed.
export async function down(knex: Knex): Promise<void> {
  for (const sync of SYNCS) await briefly(knex, (trx) => createSync(trx, sync));
  for (const column of FILLS) await fill(knex, column);
  await allowNull(knex, TableName.CertificateAuthorityCert, "caSecretId");
}
