import type { Knex } from "knex";
import { CertificateTableName as TableName } from "../../certificate-slice.ts";
import { alterOnline, buildIndex, dropIndex, hasConstraint, rejectRows } from "../online.ts";

export const config = { transaction: false };

const CERTS = TableName.CertificateAuthorityCert;
const SECRETS = TableName.CertificateAuthoritySecret;
const STAND_IN = "ca_version_stand_in_key";

const uniqueOf = (table: string): string => `${table}_caid_unique`;
const indexOf = (table: string): string => `${table}_caid_index`;

// Step 4 of 6: an authority may have more than one certificate and key. A plain index takes over the lookups by authority before
// the unique one goes. Dropping the constraint takes ACCESS EXCLUSIVE for a change of the catalog, on the table that
// import-authority-certificate or create-authority-key writes to.
export async function up(knex: Knex): Promise<void> {
  for (const table of [CERTS, SECRETS]) {
    await buildIndex(knex, indexOf(table), `"${table}" ("caId")`);
    await alterOnline(knex, { tables: [table], statements: [`ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "${uniqueOf(table)}"`] });
  }
  // The running release stores the certificate of a new root authority before its key, which step 5 would refuse. An empty key
  // stands in until the real one arrives; `ca_version_adopt_key` then puts that in its place. This was not possible while an
  // authority could have only one key. Triggers fire by name, so this one comes after `ca_version_fill_cert`.
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${STAND_IN}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO "${SECRETS}" ("caId", "encryptedPrivateKey") VALUES (NEW."caId", ''::bytea) RETURNING "id" INTO NEW."caSecretId";
      RETURN NEW;
    END $$`);
  await alterOnline(knex, {
    tables: [CERTS],
    statements: [
      `CREATE OR REPLACE TRIGGER ${STAND_IN} BEFORE INSERT ON "${CERTS}"
       FOR EACH ROW WHEN (NEW."caSecretId" IS NULL) EXECUTE FUNCTION ${STAND_IN}()`,
    ],
  });
}

export async function down(knex: Knex): Promise<void> {
  for (const table of [CERTS, SECRETS]) {
    await rejectRows(
      knex,
      `${table} has more than one row for an authority, so it cannot be limited to one again`,
      `SELECT count(*) - count(DISTINCT "caId") AS n FROM "${table}"`,
    );
  }
  await alterOnline(knex, { tables: [CERTS], statements: [`DROP TRIGGER IF EXISTS ${STAND_IN} ON "${CERTS}"`] });
  await knex.raw(`DROP FUNCTION IF EXISTS ${STAND_IN}()`);
  for (const table of [CERTS, SECRETS]) {
    const name = uniqueOf(table);
    if (!(await hasConstraint(knex, table, name))) {
      await buildIndex(knex, name, `"${table}" ("caId")`, true);
      await alterOnline(knex, {
        tables: [table],
        statements: [`ALTER TABLE "${table}" ADD CONSTRAINT "${name}" UNIQUE USING INDEX "${name}"`],
      });
    }
    await dropIndex(knex, indexOf(table));
  }
}
