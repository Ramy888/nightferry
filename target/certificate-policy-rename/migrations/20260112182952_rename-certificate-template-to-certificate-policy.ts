import type { Knex } from "knex";
import { CertificateTableName as TableName } from "../../certificate-slice.ts";
import { createOnUpdateTrigger } from "../../triggers.ts";
import { addConstraint, backfillId, fillListed, withShortLocks } from "../online.ts";
import { FILL_FUNCTIONS, MIRROR_COLUMNS, MIRROR_TABLES } from "../sync.ts";

// Every step commits on its own and can be repeated, so that a run that was interrupted can start again from the top.
export const config = { transaction: false };

const POLICIES = TableName.PkiCertificatePolicy;
const TEMPLATES = TableName.PkiCertificateTemplateV2;
const PROFILES = TableName.PkiCertificateProfile;

const POLICIES_LIST = "certificate_policies_to_copy";
const PROFILES_LIST = "certificate_profiles_to_fill";

async function sendAll(knex: Knex, statements: string[]): Promise<void> {
  for (const sql of statements) await knex.raw(sql);
}

async function createPolicies(knex: Knex): Promise<void> {
  await withShortLocks(knex, async (trx) => {
    await trx.raw(`CREATE TABLE IF NOT EXISTS "${POLICIES}" (LIKE "${TEMPLATES}" INCLUDING ALL)`);
    await createOnUpdateTrigger(trx, POLICIES);
  });
  await addConstraint(knex, {
    table: POLICIES,
    name: `${POLICIES}_projectid_foreign`,
    definition: `FOREIGN KEY ("projectId") REFERENCES "${TableName.Project}" (id) ON DELETE CASCADE`,
  });
}

/** Required through a check, which unlike SET NOT NULL alone reads the rows without holding up writes. */
async function requirePolicy(knex: Knex): Promise<void> {
  const name = `${PROFILES}_has_policy`;
  await addConstraint(knex, { table: PROFILES, name, definition: `CHECK ("certificatePolicyId" IS NOT NULL)` });
  await withShortLocks(knex, (trx) =>
    trx.raw(`ALTER TABLE "${PROFILES}" ALTER COLUMN "certificatePolicyId" SET NOT NULL, DROP CONSTRAINT "${name}"`),
  );
}

export async function up(knex: Knex): Promise<void> {
  await createPolicies(knex);
  await withShortLocks(knex, (trx) => sendAll(trx, [...MIRROR_TABLES, ...FILL_FUNCTIONS]));
  await withShortLocks(knex, (trx) =>
    sendAll(trx, [`ALTER TABLE "${PROFILES}" ADD COLUMN IF NOT EXISTS "certificatePolicyId" uuid`, ...MIRROR_COLUMNS]),
  );
  await fillListed(knex, { list: POLICIES_LIST, ids: `SELECT id FROM "${TEMPLATES}"`, fill: "copy_certificate_policy" });
  // Not sooner: until every template is copied, it would refuse new profiles of the running release.
  await addConstraint(knex, {
    table: PROFILES,
    name: `${PROFILES}_certificatepolicyid_foreign`,
    definition: `FOREIGN KEY ("certificatePolicyId") REFERENCES "${POLICIES}" (id)`,
  });
  await fillListed(knex, {
    list: PROFILES_LIST,
    ids: `SELECT id FROM "${PROFILES}" WHERE "certificatePolicyId" IS NULL`,
    fill: "fill_certificate_profile",
  });
  await requirePolicy(knex);
}

/** Takes away only what `up` added. The old names hold everything written to the new ones. */
export async function down(knex: Knex): Promise<void> {
  await withShortLocks(knex, (trx) =>
    sendAll(trx, [
      `DROP TRIGGER IF EXISTS "${PROFILES}_updatedAt_then_policy" ON "${PROFILES}"`,
      `ALTER TABLE "${PROFILES}" DROP COLUMN IF EXISTS "certificatePolicyId"`,
      "DROP FUNCTION IF EXISTS certificate_profiles_policy, fill_certificate_profile, copy_certificate_policy",
    ]),
  );
  await withShortLocks(knex, async (trx) => {
    await sendAll(trx, [
      `DROP TRIGGER IF EXISTS mirror ON "${TEMPLATES}"`,
      `DROP TRIGGER IF EXISTS take_turns ON "${TEMPLATES}"`,
      `DROP TABLE IF EXISTS "${POLICIES}", "${POLICIES_LIST}", "${PROFILES_LIST}"`,
      "DROP FUNCTION IF EXISTS certificate_templates_to_policies, certificate_policies_to_templates, certificate_policies_take_turns",
    ]);
    // Or the next `up` would take its backfills for finished.
    if (await trx.schema.hasTable("nightferry_backfill")) {
      await trx("nightferry_backfill").whereIn("id", [POLICIES_LIST, PROFILES_LIST].map(backfillId)).delete();
    }
  });
}
