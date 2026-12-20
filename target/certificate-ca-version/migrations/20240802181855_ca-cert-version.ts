import type { Knex } from "knex";
import type { Client } from "pg";

import { ensureIndex } from "../../../src/backfill/index-state.ts";
import { briefly } from "../../certificates/online.ts";
import { CertificateTableName as TableName } from "../../certificate-slice.ts";
import { allowNull, createSync, dropSyncs, FILLS, fill, requireValues, syncNamed } from "../online.ts";

// Every step commits on its own, so no lock outlives its step, and every step can run again after an interruption. A
// step that needs a strong lock waits at most 100 ms for it, lets the queued writes through and tries again. Postgres
// also refuses CREATE INDEX CONCURRENTLY inside a transaction.
export const config = { transaction: false };

const AUTHORITY = TableName.CertificateAuthority;
const AUTHORITY_CERT = TableName.CertificateAuthorityCert;
const SECRET = TableName.CertificateAuthoritySecret;
const CERTIFICATE = TableName.Certificate;

// The names Knex gave these in upstream's migration.
const FOREIGN_KEYS = [
  { table: AUTHORITY_CERT, name: "certificate_authority_certs_casecretid_foreign", column: "caSecretId", parent: SECRET, onDelete: "ON DELETE CASCADE" },
  { table: AUTHORITY, name: "certificate_authorities_activecacertid_foreign", column: "activeCaCertId", parent: AUTHORITY_CERT, onDelete: "" },
  { table: CERTIFICATE, name: "certificates_cacertid_foreign", column: "caCertId", parent: AUTHORITY_CERT, onDelete: "" },
];
const UNIQUES = [
  { table: AUTHORITY_CERT, name: "certificate_authority_certs_caid_unique" },
  { table: SECRET, name: "certificate_authority_secret_caid_unique" },
];
// The unique constraints are the only index on "caId", which every lookup of an authority's certificate or key needs.
const INDEXES = UNIQUES.map(({ table }) => ({ table, name: `${table}_caid_index` }));

// A build whose migration was killed can still be running in the database.
const WAIT_FOR_BUILD_MS = 10 * 60_000;

// ACCESS EXCLUSIVE, for changes to the catalog only: nullable columns without a default rewrite no row. A column comes
// with its triggers, so no write of the running release afterwards is missed.
async function addColumns(knex: Knex): Promise<void> {
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${AUTHORITY_CERT}" ADD COLUMN IF NOT EXISTS "version" integer, ADD COLUMN IF NOT EXISTS "caSecretId" uuid`);
    await createSync(trx, syncNamed("sync_certificate_authority_certs_to_version"));
    await createSync(trx, syncNamed("sync_certificate_authority_certs_to_casecretid"));
  });
  await briefly(knex, (trx) => createSync(trx, syncNamed("sync_certificate_authority_secret_to_casecretid")));
  await briefly(knex, (trx) => trx.raw(`ALTER TABLE "${AUTHORITY}" ADD COLUMN IF NOT EXISTS "activeCaCertId" uuid`));
  await briefly(knex, (trx) => createSync(trx, syncNamed("sync_certificate_authority_certs_to_activecacertid")));
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${CERTIFICATE}" ADD COLUMN IF NOT EXISTS "caCertId" uuid`);
    await createSync(trx, syncNamed("sync_certificates_to_cacertid"));
  });
}

// Adds the key NOT VALID unless it exists, then always validates it, so a key an interrupted run left NOT VALID is
// finished too.
async function ensureForeignKey(knex: Knex, { table, name, column, parent, onDelete }: (typeof FOREIGN_KEYS)[number]): Promise<void> {
  // SHARE ROW EXCLUSIVE on both tables, for a change to the catalog only: NOT VALID reads no row.
  await briefly(knex, async (trx) => {
    const { rows } = await trx.raw<{ rows: unknown[] }>("SELECT 1 FROM pg_constraint WHERE conrelid = ?::regclass AND conname = ?", [
      table,
      name,
    ]);
    if (rows.length > 0) return;
    await trx.raw(`ALTER TABLE "${table}" ADD CONSTRAINT "${name}" FOREIGN KEY ("${column}") REFERENCES "${parent}" ("id") ${onDelete} NOT VALID`);
  });
  // SHARE UPDATE EXCLUSIVE lets writes go on while the rows are read. Does nothing to a valid key.
  await knex.raw(`ALTER TABLE "${table}" VALIDATE CONSTRAINT "${name}"`);
}

// Weak locks that let writes go on, also while they are waited for. A lock_timeout here would only leave an invalid
// index behind.
async function buildIndexes(knex: Knex): Promise<void> {
  const client: Client = await knex.client.acquireConnection();
  try {
    for (const { table, name } of INDEXES) {
      const createSql = `CREATE INDEX CONCURRENTLY "${name}" ON "${table}" ("caId")`;
      await ensureIndex({ client, name, createSql, waitMs: WAIT_FOR_BUILD_MS });
    }
  } finally {
    await knex.client.releaseConnection(client);
  }
}

export async function up(knex: Knex): Promise<void> {
  await addColumns(knex);
  // Locks one batch of rows at a time. The active certificates come before the certificates that name them.
  for (const column of FILLS) await fill(knex, column);
  for (const key of FOREIGN_KEYS) await ensureForeignKey(knex, key);
  await requireValues(knex, AUTHORITY_CERT, "version");
  await requireValues(knex, CERTIFICATE, "caCertId");
  // "caSecretId" stays nullable until the contract step: the running release stores a new root authority's certificate
  // before its key, and the trigger on the keys fills it in only then.
  await buildIndexes(knex);
  // ACCESS EXCLUSIVE, for a change to the catalog only. Lets the next release give an authority more certificates.
  for (const { table, name } of UNIQUES) {
    await briefly(knex, (trx) => trx.raw(`ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "${name}"`));
  }
}

// Leaves the columns and their values in place, nullable, and the indexes on "caId". As upstream's `down`, it does not
// bring the unique constraints back: the next release may have given an authority a second certificate.
export async function down(knex: Knex): Promise<void> {
  await dropSyncs(knex);
  for (const { table, name } of [...FOREIGN_KEYS].reverse()) {
    // ACCESS EXCLUSIVE on both tables, for a change to the catalog only.
    await briefly(knex, (trx) => trx.raw(`ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "${name}"`));
  }
  await allowNull(knex, CERTIFICATE, "caCertId");
  await allowNull(knex, AUTHORITY_CERT, "caSecretId");
  await allowNull(knex, AUTHORITY_CERT, "version");
}
