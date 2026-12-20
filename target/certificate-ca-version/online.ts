import type { Knex } from "knex";

import { briefly } from "../certificates/online.ts";
import { CertificateTableName as TableName } from "../certificate-slice.ts";

const AUTHORITY = TableName.CertificateAuthority;
const AUTHORITY_CERT = TableName.CertificateAuthorityCert;
const SECRET = TableName.CertificateAuthoritySecret;
const CERTIFICATE = TableName.Certificate;

const BATCH = 1000;

/** The key of authority `caId`: its newest, as an authority had only one before the migration. */
const keyOf = (caId: string): string =>
  `(SELECT s."id" FROM "${SECRET}" AS s WHERE s."caId" = ${caId} ORDER BY s."createdAt" DESC, s."id" DESC LIMIT 1)`;

/** The certificate of authority `caId` with the highest version. */
const newestCertificateOf = (caId: string): string =>
  `(SELECT c."id" FROM "${AUTHORITY_CERT}" AS c WHERE c."caId" = ${caId}
    ORDER BY c."version" DESC NULLS LAST, c."createdAt" DESC, c."id" DESC LIMIT 1)`;

/** The certificate that authority `caId` signs with: the active one, else its newest. */
const signingCertificateOf = (caId: string): string =>
  `COALESCE((SELECT a."activeCaCertId" FROM "${AUTHORITY}" AS a WHERE a."id" = ${caId}), ${newestCertificateOf(caId)})`;

interface Sync {
  name: string;
  table: string;
  timing: string;
  body: string;
}

// The running release writes only the old shape. Each trigger fills in what the next release reads, and leaves alone
// what a release wrote itself.
export const SYNCS: Sync[] = [
  {
    name: "sync_certificate_authority_certs_to_version",
    table: AUTHORITY_CERT,
    timing: `BEFORE INSERT OR UPDATE OF "version"`,
    body: `NEW."version" := COALESCE(NEW."version", 1); RETURN NEW;`,
  },
  {
    name: "sync_certificate_authority_certs_to_casecretid",
    table: AUTHORITY_CERT,
    timing: `BEFORE INSERT OR UPDATE OF "caId", "caSecretId"`,
    body: `NEW."caSecretId" := COALESCE(NEW."caSecretId", ${keyOf('NEW."caId"')}); RETURN NEW;`,
  },
  // The running release creates a root authority's certificate before its key, in one transaction.
  {
    name: "sync_certificate_authority_secret_to_casecretid",
    table: SECRET,
    timing: "AFTER INSERT",
    body: `UPDATE "${AUTHORITY_CERT}" SET "caSecretId" = NEW."id" WHERE "caId" = NEW."caId" AND "caSecretId" IS NULL;
           RETURN NULL;`,
  },
  {
    name: "sync_certificate_authority_certs_to_activecacertid",
    table: AUTHORITY_CERT,
    timing: "AFTER INSERT",
    body: `UPDATE "${AUTHORITY}" SET "activeCaCertId" = NEW."id" WHERE "id" = NEW."caId" AND "activeCaCertId" IS NULL;
           RETURN NULL;`,
  },
  {
    name: "sync_certificates_to_cacertid",
    table: CERTIFICATE,
    timing: `BEFORE INSERT OR UPDATE OF "caId", "caCertId"`,
    body: `NEW."caCertId" := COALESCE(NEW."caCertId", ${signingCertificateOf('NEW."caId"')}); RETURN NEW;`,
  },
];

export async function createSync(trx: Knex.Transaction, { name, table, timing, body }: Sync): Promise<void> {
  await trx.raw(`CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger AS $$ BEGIN ${body} END; $$ LANGUAGE plpgsql`);
  await trx.raw(`CREATE OR REPLACE TRIGGER ${name} ${timing} ON "${table}" FOR EACH ROW EXECUTE FUNCTION ${name}()`);
}

/** Drops the triggers and their functions, each table in a short transaction of its own. */
export async function dropSyncs(knex: Knex): Promise<void> {
  for (const { name, table } of SYNCS) {
    // SHARE ROW EXCLUSIVE on the table, for a change to the catalog only.
    await briefly(knex, async (trx) => {
      await trx.raw(`DROP TRIGGER IF EXISTS ${name} ON "${table}"`);
      await trx.raw(`DROP FUNCTION IF EXISTS ${name}()`);
    });
  }
}

export const syncNamed = (name: string): Sync => {
  const sync = SYNCS.find((candidate) => candidate.name === name);
  if (sync === undefined) throw new RangeError(`no trigger named ${name}`);
  return sync;
};

interface Fill {
  table: string;
  column: string;
  /** The value for row `t`. */
  value: string;
}

export const FILLS: Fill[] = [
  { table: AUTHORITY_CERT, column: "version", value: "1" },
  { table: AUTHORITY_CERT, column: "caSecretId", value: keyOf('t."caId"') },
  { table: AUTHORITY, column: "activeCaCertId", value: newestCertificateOf('t."id"') },
  { table: CERTIFICATE, column: "caCertId", value: signingCertificateOf('t."caId"') },
];

/**
 * Fills a column where it is NULL, 1,000 rows by id at a time, each batch in a short transaction of its own. `runBackfill`
 * cannot do this: it walks an integer key, and these tables have only a uuid. A row with nothing to name is not touched.
 */
export async function fill(knex: Knex, { table, column, value }: Fill): Promise<void> {
  let last: string | null = null;
  do {
    const after: string | null = last;
    last = await briefly(knex, async (trx): Promise<string | null> => {
      const { rows } = await trx.raw<{ rows: { id: string }[] }>(
        `WITH batch AS (
           SELECT t."id", t."${column}" IS NULL AS "empty" FROM "${table}" AS t
           WHERE ?::uuid IS NULL OR t."id" > ?::uuid ORDER BY t."id" LIMIT ${BATCH}
         ), found AS (
           SELECT t."id", ${value} AS "value" FROM "${table}" AS t JOIN batch ON batch."id" = t."id" WHERE batch."empty"
         ), filled AS (
           UPDATE "${table}" AS t SET "${column}" = found."value"
           FROM found WHERE t."id" = found."id" AND found."value" IS NOT NULL AND t."${column}" IS NULL
         )
         SELECT "id"::text AS "id" FROM batch ORDER BY "id" DESC LIMIT 1`,
        [after, after],
      );
      return rows[0]?.id ?? null;
    });
  } while (last !== null);
}

async function isNullable(knex: Knex, table: string, column: string): Promise<boolean> {
  const { rows } = await knex.raw<{ rows: { nullable: boolean }[] }>(
    `SELECT is_nullable = 'YES' AS nullable FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = ? AND column_name = ?`,
    [table, column],
  );
  return rows[0]?.nullable ?? false;
}

const checkName = (table: string, column: string): string => `${table}_${column.toLowerCase()}_not_null`;

/**
 * Makes a column NOT NULL through a check that is validated first, so that SET NOT NULL reads no row under its lock. Fails
 * with 23514 while a row is still NULL, and can then run again.
 */
export async function requireValues(knex: Knex, table: string, column: string): Promise<void> {
  if (!(await isNullable(knex, table, column))) return;
  const check = checkName(table, column);
  // ACCESS EXCLUSIVE, for a change to the catalog only. Dropped first in case an interrupted run left it NOT VALID.
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "${check}"`);
    await trx.raw(`ALTER TABLE "${table}" ADD CONSTRAINT "${check}" CHECK ("${column}" IS NOT NULL) NOT VALID`);
  });
  // SHARE UPDATE EXCLUSIVE lets writes go on while the rows are read.
  await knex.raw(`ALTER TABLE "${table}" VALIDATE CONSTRAINT "${check}"`);
  // In one statement Postgres would drop the check before it could spare the scan.
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${table}" ALTER COLUMN "${column}" SET NOT NULL`);
    await trx.raw(`ALTER TABLE "${table}" DROP CONSTRAINT "${check}"`);
  });
}

/** Undoes `requireValues`, also after an interrupted run. */
export async function allowNull(knex: Knex, table: string, column: string): Promise<void> {
  if (!(await knex.schema.hasColumn(table, column))) return;
  // ACCESS EXCLUSIVE, for a change to the catalog only.
  await briefly(knex, async (trx) => {
    await trx.raw(`ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "${checkName(table, column)}"`);
    await trx.raw(`ALTER TABLE "${table}" ALTER COLUMN "${column}" DROP NOT NULL`);
  });
}
