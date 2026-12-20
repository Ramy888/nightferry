import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { metadataCertificate } from "../../target/metadata-certificate/target.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";

const insertEntry = (db: Knex, ...owner: string[]) => on(db, "resource_metadata").insert([filled("key", "value", "orgId", ...owner)]);

const oldQueries = (db: Knex) => [
  insertEntry(db, "secretId"),
  on(db, "certificates")
    .where((b) => void b.where({ id: 1 }))
    .update(filled("status", "revokedAt", "revocationReason")),
];

describe("metadata-certificate", () => {
  const { prepare, cleanUp, checks } = sliceChecks(metadataCertificate, {
    rows: 1000,
    oldQueries,
    newQueries: (db) => [
      ...oldQueries(db),
      insertEntry(db, "certificateId"),
      insertEntry(db, "certificateRequestId", "certificateRequestCreatedAt"),
    ],
    shapes: [
      {
        name: "metadata on secrets, identities, users and dynamic secrets, some of it encrypted",
        sql: `SELECT count(*)::int AS entries, count("secretId")::int AS on_secrets, count("identityId")::int AS on_identities,
                     count("userId")::int AS on_users, count("dynamicSecretId")::int AS on_dynamic_secrets,
                     count("encryptedValue")::int AS encrypted
              FROM resource_metadata`,
        row: { entries: 1000, on_secrets: 700, on_identities: 100, on_users: 100, on_dynamic_secrets: 100, encrypted: 50 },
      },
    ],
    nonsense: {
      "an index whose build failed": `UPDATE pg_index SET indisvalid = false WHERE indrelid = 'resource_metadata'::regclass AND NOT indisprimary`,
      "metadata of secrets given to a certificate": `UPDATE resource_metadata SET "certificateId" = (SELECT id FROM certificates LIMIT 1)`,
      "metadata of certificates that do not exist": `UPDATE resource_metadata SET "certificateId" = gen_random_uuid() WHERE "certificateId" IS NOT NULL`,
      "requests named with another time": `UPDATE resource_metadata SET "certificateRequestCreatedAt" = now() WHERE "certificateRequestId" IS NOT NULL`,
      "deleted metadata": `DELETE FROM resource_metadata WHERE "userId" IS NOT NULL`,
      "deleted certificates": `DELETE FROM certificates WHERE status = 'active'`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
