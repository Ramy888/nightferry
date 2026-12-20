import { CertificateTableName as TableName } from "../certificate-slice.ts";

const POLICIES = TableName.PkiCertificatePolicy;
const TEMPLATES = TableName.PkiCertificateTemplateV2;
const PROFILES = TableName.PkiCertificateProfile;

/** The columns of the primary key and of the unique constraint. */
const KEYS = ["id", "projectId", "name"];
const OTHERS = [
  ...["description", "subject", "sans", "keyUsages", "extendedKeyUsages", "algorithms", "validity"],
  ...["createdAt", "updatedAt"],
];
const COLUMNS = [...KEYS, ...OTHERS];

const listOf = (prefix = "", columns = COLUMNS): string => columns.map((column) => `${prefix}"${column}"`).join(", ");

const updateTwin = (to: string, columns: string[]): string =>
  `UPDATE "${to}" AS twin SET (${listOf("", columns)}) = ROW (${listOf("NEW.", columns)})
   WHERE twin.id = OLD.id AND (${listOf("twin.", columns)}) IS DISTINCT FROM (${listOf("NEW.", columns)});`;

const triggerFunction = (name: string, body: string): string =>
  `CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} END $$`;

/**
 * Repeats a write on the table `to`. The trigger there answers with the same write, which then finds nothing to change: that
 * ends it, and unlike a guard on the depth of triggers it also works for writes that come from another trigger.
 *
 * An update that names a key column locks the row against foreign key checks, even when the value stays the same. A profile
 * being created checks both tables, so that would deadlock: the keys are named only when they change.
 */
const mirrorFunction = (name: string, to: string): string =>
  triggerFunction(
    name,
    `IF TG_OP = 'INSERT' THEN
       INSERT INTO "${to}" (${listOf()}) VALUES (${listOf("NEW.")}) ON CONFLICT (id) DO NOTHING;
     ELSIF TG_OP = 'DELETE' THEN
       DELETE FROM "${to}" WHERE id = OLD.id;
     ELSIF (${listOf("NEW.", KEYS)}) IS DISTINCT FROM (${listOf("OLD.", KEYS)}) THEN
       ${updateTwin(to, COLUMNS)}
     ELSE
       ${updateTwin(to, OTHERS)}
     END IF;
     RETURN NULL;`,
  );

const mirrorTriggers = (table: string, mirror: string): string[] => [
  `CREATE OR REPLACE TRIGGER take_turns BEFORE UPDATE OR DELETE ON "${table}"
   FOR EACH STATEMENT EXECUTE FUNCTION certificate_policies_take_turns()`,
  `CREATE OR REPLACE TRIGGER mirror AFTER INSERT OR UPDATE OR DELETE ON "${table}"
   FOR EACH ROW EXECUTE FUNCTION ${mirror}()`,
];

/** Keeps the templates and the policies equal, whichever of the two tables a release writes to. */
export const MIRROR_TABLES: string[] = [
  // Each release locks the row of its own table first and then the twin. Without turns, two that change the same row deadlock.
  triggerFunction(
    "certificate_policies_take_turns",
    `PERFORM pg_advisory_xact_lock(hashtextextended('${POLICIES}', 0)); RETURN NULL;`,
  ),
  mirrorFunction("certificate_templates_to_policies", POLICIES),
  mirrorFunction("certificate_policies_to_templates", TEMPLATES),
  ...mirrorTriggers(POLICIES, "certificate_policies_to_templates"),
  ...mirrorTriggers(TEMPLATES, "certificate_templates_to_policies"),
];

/** Keeps both columns of a profile equal, whichever of the two a release writes to. */
export const MIRROR_COLUMNS: string[] = [
  triggerFunction(
    "certificate_profiles_policy",
    `IF TG_OP = 'INSERT' THEN
       NEW."certificatePolicyId" := COALESCE(NEW."certificatePolicyId", NEW."certificateTemplateId");
       NEW."certificateTemplateId" := COALESCE(NEW."certificateTemplateId", NEW."certificatePolicyId");
     ELSIF NEW."certificateTemplateId" IS DISTINCT FROM OLD."certificateTemplateId" THEN
       NEW."certificatePolicyId" := NEW."certificateTemplateId";
     ELSIF NEW."certificatePolicyId" = NEW."certificateTemplateId" AND OLD."certificatePolicyId" IS NULL THEN
       -- The backfill is no change of the profile.
       NEW."updatedAt" := OLD."updatedAt";
     ELSIF NEW."certificatePolicyId" IS DISTINCT FROM OLD."certificatePolicyId" THEN
       NEW."certificateTemplateId" := NEW."certificatePolicyId";
     END IF;
     RETURN NEW;`,
  ),
  // Triggers run in the order of their names, and this one has to come after "pki_certificate_profiles_updatedAt".
  `CREATE OR REPLACE TRIGGER "${PROFILES}_updatedAt_then_policy" BEFORE INSERT OR UPDATE ON "${PROFILES}"
   FOR EACH ROW EXECUTE FUNCTION certificate_profiles_policy()`,
];

export const FILL_FUNCTIONS: string[] = [
  // The lock makes it wait for an update under way, whose trigger finds no policy to change yet.
  `CREATE OR REPLACE FUNCTION copy_certificate_policy(template uuid) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN
     INSERT INTO "${POLICIES}" (${listOf()})
     SELECT ${listOf()} FROM "${TEMPLATES}" WHERE id = template FOR SHARE
     ON CONFLICT (id) DO NOTHING;
     RETURN true;
   END $$`,
  `CREATE OR REPLACE FUNCTION fill_certificate_profile(profile uuid) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN
     UPDATE "${PROFILES}" SET "certificatePolicyId" = "certificateTemplateId" WHERE id = profile AND "certificatePolicyId" IS NULL;
     RETURN true;
   END $$`,
];
