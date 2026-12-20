import type { Knex } from "knex";
import { CertificateTableName as TableName } from "../../certificate-slice.ts";
import { alterOnline } from "../online.ts";

export const config = { transaction: false };

const { Certificate, CertificateAuthority, CertificateAuthorityCert, CertificateAuthoritySecret } = TableName;

interface SyncTrigger {
  name: string;
  table: string;
  /** When it fires, up to the function it calls. */
  fires: string;
  body: string;
}

const TRIGGERS: SyncTrigger[] = [
  {
    // import-authority-certificate of the running release names neither a version nor a key.
    name: "ca_version_fill_cert",
    table: CertificateAuthorityCert,
    fires: `BEFORE INSERT ON "${CertificateAuthorityCert}" FOR EACH ROW WHEN (NEW."version" IS NULL OR NEW."caSecretId" IS NULL)`,
    body: `
      NEW."version" := COALESCE(NEW."version", (
        SELECT COALESCE(max(cert."version"), 0) + 1 FROM "${CertificateAuthorityCert}" cert WHERE cert."caId" = NEW."caId"
      ));
      NEW."caSecretId" := COALESCE(NEW."caSecretId", (
        SELECT secret."id" FROM "${CertificateAuthoritySecret}" secret WHERE secret."caId" = NEW."caId"
        ORDER BY secret."createdAt" DESC, secret."id" DESC LIMIT 1
      ));`,
  },
  {
    // The running release does not say which certificate is active, and the next one looks for it on the authority.
    name: "ca_version_activate",
    table: CertificateAuthorityCert,
    fires: `AFTER INSERT ON "${CertificateAuthorityCert}" FOR EACH ROW`,
    body: `
      UPDATE "${CertificateAuthority}" SET "activeCaCertId" = NEW."id" WHERE "id" = NEW."caId" AND "activeCaCertId" IS NULL;`,
  },
  {
    // For a new root authority the running release stores the certificate first and its key after it, in one transaction. The
    // certificate then names no key yet, or an empty one that stands in for it (see the trigger of step 4).
    name: "ca_version_adopt_key",
    table: CertificateAuthoritySecret,
    fires: `AFTER INSERT ON "${CertificateAuthoritySecret}" FOR EACH ROW WHEN (NEW."encryptedPrivateKey" <> ''::bytea)`,
    body: `
      UPDATE "${CertificateAuthorityCert}" SET "caSecretId" = NEW."id"
      WHERE "caId" = NEW."caId" AND ("caSecretId" IS NULL OR "caSecretId" IN (
        SELECT secret."id" FROM "${CertificateAuthoritySecret}" secret
        WHERE secret."caId" = NEW."caId" AND secret."encryptedPrivateKey" = ''::bytea
      ));
      DELETE FROM "${CertificateAuthoritySecret}" WHERE "caId" = NEW."caId" AND "encryptedPrivateKey" = ''::bytea;`,
  },
  {
    // issue-certificate of the running release does not name the certificate it was signed with.
    name: "ca_version_fill_issued",
    table: Certificate,
    fires: `BEFORE INSERT ON "${Certificate}" FOR EACH ROW WHEN (NEW."caCertId" IS NULL)`,
    body: `
      NEW."caCertId" := COALESCE(
        (SELECT ca."activeCaCertId" FROM "${CertificateAuthority}" ca WHERE ca."id" = NEW."caId"),
        (SELECT cert."id" FROM "${CertificateAuthorityCert}" cert WHERE cert."caId" = NEW."caId" ORDER BY cert."version" DESC LIMIT 1)
      );`,
  },
];

// Step 2 of 6: every row the running release adds from now on gets its new columns. CREATE TRIGGER takes SHARE ROW EXCLUSIVE on
// one table, which holds up its writers only while the catalog changes, and waits for the writes that began without the trigger.
export async function up(knex: Knex): Promise<void> {
  for (const { name, table, fires, body } of TRIGGERS) {
    await knex.raw(`CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NEW; END $$`);
    await alterOnline(knex, { tables: [table], statements: [`CREATE OR REPLACE TRIGGER ${name} ${fires} EXECUTE FUNCTION ${name}()`] });
  }
}

export async function down(knex: Knex): Promise<void> {
  for (const { name, table } of TRIGGERS) {
    await alterOnline(knex, { tables: [table], statements: [`DROP TRIGGER IF EXISTS ${name} ON "${table}"`] });
    await knex.raw(`DROP FUNCTION IF EXISTS ${name}()`);
  }
}
