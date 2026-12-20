import { TableName } from "../secret-tables.ts";
import { fill, idSql, insertRows } from "../seeding.ts";

export const ORGANIZATIONS = 10;
export const SECRETS = 2000;
const CERTIFICATES = 2000;
const USERS = 20;
const IDENTITIES = 100;
const DYNAMIC_SECRETS = 50;

/** When certificate request number `n` was made: its metadata names the request by id and by this time. */
export const requestedAt = (n: number): Date => new Date(Date.UTC(2026, 0, 1) + n * 1000);

const ENCRYPTED = "g % 20 = 3";

const METADATA = insertRows(TableName.ResourceMetadata, {
  id: idSql("metadata", "g"),
  key: "(ARRAY['owner', 'team', 'environment', 'cost-center'])[g % 4 + 1]",
  value: `CASE WHEN NOT (${ENCRYPTED}) THEN 'value-' || g END`,
  encryptedValue: `CASE WHEN ${ENCRYPTED} THEN sha256(convert_to('value-' || g, 'UTF8')) END`,
  orgId: idSql("organization", `g % ${ORGANIZATIONS} + 1`),
  identityId: `CASE WHEN g % 10 = 0 THEN ${idSql("identity", `g % ${IDENTITIES} + 1`)} END`,
  userId: `CASE WHEN g % 10 = 1 THEN ${idSql("user", `g % ${USERS} + 1`)} END`,
  dynamicSecretId: `CASE WHEN g % 10 = 2 THEN ${idSql("dynamicSecret", `g % ${DYNAMIC_SECRETS} + 1`)} END`,
  secretId: `CASE WHEN g % 10 > 2 THEN ${idSql("secret", `g % ${SECRETS} + 1`)} END`,
});

const numbered = (table: string, kind: string): string => insertRows(table, { id: idSql(kind, "g") });

/** Fills the slice with `rows` entries of metadata, most of them on secrets, and with certificates and requests that have none yet. */
export const seed = (url: string, rows: number): Promise<void> =>
  fill(url, [
    [numbered(TableName.Organization, "organization"), ORGANIZATIONS],
    [numbered(TableName.Users, "user"), USERS],
    [numbered(TableName.Identity, "identity"), IDENTITIES],
    [numbered(TableName.DynamicSecret, "dynamicSecret"), DYNAMIC_SECRETS],
    [numbered(TableName.SecretV2, "secret"), SECRETS],
    [insertRows(TableName.Certificate, { id: idSql("certificate", "g"), status: "'active'" }), CERTIFICATES],
    [
      insertRows(TableName.CertificateRequests, {
        id: idSql("certificateRequest", "g"),
        createdAt: "TIMESTAMPTZ '2026-01-01 00:00:00+00' + g * INTERVAL '1 second'",
      }),
      CERTIFICATES,
    ],
    [METADATA, rows],
  ]);
