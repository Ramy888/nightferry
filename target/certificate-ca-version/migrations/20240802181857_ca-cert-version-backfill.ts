import type { Knex } from "knex";
import { type BackfillPlan, runBackfill } from "../../../src/backfill/backfill.ts";
import { CertificateTableName as TableName } from "../../certificate-slice.ts";
import { buildIndex, connectionUrl, dropIndex } from "../online.ts";

export const config = { transaction: false };

const BATCH_SIZE = 1000;
const PROGRESS_TABLE = "nightferry_backfill";
/** Orders the rows by a bigint, which `runBackfill` needs and an id that is a uuid is not. Written as Postgres prints it. */
const KEY = "uuid_hash_extended(id, (0)::bigint)";

const viewOf = (table: string): string => `ca_version_fill_${table}`;
const indexOf = (table: string): string => `ca_version_key_${table}`;

const fill = (table: string, set: string, where: string): BackfillPlan & { source: string } => ({
  id: `ca-cert-version:${table}`,
  source: table,
  table: viewOf(table),
  key: "fillKey",
  set,
  where,
  batchSize: BATCH_SIZE,
});

/** The only certificate of an authority: its unique constraint is still there. */
const certificateOf = (authority: string): string =>
  `SELECT cert."id" FROM "${TableName.CertificateAuthorityCert}" cert WHERE cert."caId" = ${authority}`;
const ownCertificate = certificateOf(`"${viewOf(TableName.CertificateAuthority)}"."id"`);

const FILLS = [
  fill(
    TableName.CertificateAuthorityCert,
    `"version" = COALESCE("version", 1), "caSecretId" = COALESCE("caSecretId", (
       SELECT secret."id" FROM "${TableName.CertificateAuthoritySecret}" secret
       WHERE secret."caId" = "${viewOf(TableName.CertificateAuthorityCert)}"."caId"
     ))`,
    `"version" IS NULL OR "caSecretId" IS NULL`,
  ),
  fill(TableName.CertificateAuthority, `"activeCaCertId" = (${ownCertificate})`, `"activeCaCertId" IS NULL AND EXISTS (${ownCertificate})`),
  fill(TableName.Certificate, `"caCertId" = (${certificateOf(`"${viewOf(TableName.Certificate)}"."caId"`)})`, `"caCertId" IS NULL`),
];

// Step 3 of 6: the rows from before the triggers, 1000 in a transaction. A batch takes ROW EXCLUSIVE, which no writer waits for,
// and locks only its own rows, so at most revoke-certificate or enable-authority waits for one batch. The index is built with
// CONCURRENTLY; it and the view are gone again when the rows are filled.
export async function up(knex: Knex): Promise<void> {
  for (const { source, ...plan } of FILLS) {
    await buildIndex(knex, indexOf(source), `"${source}" (${KEY})`);
    // Without statistics on the key Postgres may read the whole table for every batch.
    await knex.raw(`ANALYZE "${source}"`);
    await knex.raw(`CREATE OR REPLACE VIEW "${plan.table}" AS SELECT *, ${KEY} AS "${plan.key}" FROM "${source}"`);
    await runBackfill({ url: connectionUrl(knex), plan, lockTimeoutMs: 100, retries: 8 });
    await knex.raw(`DROP VIEW "${plan.table}"`);
    await dropIndex(knex, indexOf(source));
  }
}

/** Forgets the progress, or the next `up` would take the new, empty columns for filled. */
export async function down(knex: Knex): Promise<void> {
  for (const { source, table } of FILLS) {
    await knex.raw(`DROP VIEW IF EXISTS "${table}"`);
    await dropIndex(knex, indexOf(source));
  }
  if (!(await knex.schema.hasTable(PROGRESS_TABLE))) return;
  const ids = FILLS.map(({ id }) => id);
  await knex(PROGRESS_TABLE).whereIn("id", ids).delete();
}
