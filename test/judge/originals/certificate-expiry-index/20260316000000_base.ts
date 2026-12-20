import type { Knex } from "knex";
import { up as createLaterTables } from "../../../../target/certificate-order-id/migrations/20260824000000_base.ts";
import { TableName } from "../../../../target/tables.ts";

export { down } from "../../../../target/certificate-order-id/migrations/20260824000000_base.ts";

// Not upstream's: Nightferry's own base, `certificates` as it stands just before upstream's
// `20260316124623_certificate-cleanup`: that of `certificate-order-id`, less what came in between.
export async function up(knex: Knex): Promise<void> {
  await createLaterTables(knex);
  await knex.schema.alterTable(TableName.Certificate, (t) => {
    t.dropColumns("externalMetadata", "applicationId", "keySource", "hsmConnectorId", "hsmKeyLabel", "hsmPublicKeySpki");
    t.dropColumn("subjectDomainComponents");
    t.index("fingerprintSha256");
  });
}
