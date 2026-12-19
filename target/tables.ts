import type { Knex } from "knex";

/** The tables of the slices that have no schema of their own, named as upstream's `TableName` names them. */
export const TableName = {
  Certificate: "certificates",
  CertificateAuthority: "certificate_authorities",
  CertificateAuthorityCert: "certificate_authority_certs",
  CertificateRequests: "certificate_requests",
  CertificateTemplate: "certificate_templates",
  Identity: "identities",
  IdentityAccessToken: "identity_access_tokens",
  IdentityUaClientSecret: "identity_ua_client_secrets",
  Organization: "organizations",
  PkiCertificateProfile: "pki_certificate_profiles",
  PkiSubscriber: "pki_subscribers",
  Project: "projects",
  SecretV2: "secrets_v2",
  SecretVersionV2: "secret_versions_v2",
  Users: "users",
} as const;

export const uuidPrimaryKey = (knex: Knex, t: Knex.CreateTableBuilder) =>
  t.uuid("id").primary().defaultTo(knex.raw("gen_random_uuid()"));

/** Creates parent tables of which a slice uses nothing but the id. */
export async function createParents(knex: Knex, tables: string[]): Promise<void> {
  for (const table of tables) await knex.schema.createTable(table, (t) => void uuidPrimaryKey(knex, t));
}

export async function dropTables(knex: Knex, tables: string[]): Promise<void> {
  for (const table of tables) await knex.schema.dropTableIfExists(table);
}
