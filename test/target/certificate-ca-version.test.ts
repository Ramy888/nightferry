import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { certificateCaVersion } from "../../target/certificate-ca-version/target.ts";
import { EARLY_COLUMNS, insert, revoke, updateById } from "./certificate-queries.ts";
import { sliceChecks } from "./slice-contract.ts";

const AUTHORITY = [
  ...["projectId", "type", "organization", "ou", "country", "province", "locality", "friendlyName", "commonName", "status", "dn"],
  ...["keyAlgorithm", "maxPathLength", "notBefore", "notAfter", "serialNumber"],
];
const AUTHORITY_CERT = ["caId", "encryptedCertificate", "encryptedCertificateChain"];
const VERSIONED_CERT = [...AUTHORITY_CERT, "version", "caSecretId"];

const unchanged = (db: Knex) => [
  insert(db, "certificate_authorities", AUTHORITY),
  insert(db, "certificate_authority_secret", ["caId", "encryptedPrivateKey"]),
  updateById(db, "certificate_authorities", ["status"]),
  revoke(db),
];

describe("certificate-ca-version", () => {
  const { prepare, cleanUp, checks } = sliceChecks(certificateCaVersion, {
    rows: 1000,
    oldQueries: (db) => [
      insert(db, "certificates", [...EARLY_COLUMNS, "caId"]),
      insert(db, "certificate_authority_certs", AUTHORITY_CERT),
      ...unchanged(db),
    ],
    newQueries: (db) => [
      insert(db, "certificates", [...EARLY_COLUMNS, "caId", "caCertId"]),
      insert(db, "certificate_authority_certs", VERSIONED_CERT),
      insert(db, "certificate_authority_certs", VERSIONED_CERT),
      updateById(db, "certificate_authorities", ["activeCaCertId", "notBefore", "notAfter"]),
      ...unchanged(db),
    ],
    shapes: [
      {
        name: "authorities with a certificate, with only a key and with neither",
        sql: `SELECT count(cert.id)::int AS with_certificate,
                     count(*) FILTER (WHERE cert.id IS NOT NULL AND secret.id IS NULL)::int AS without_its_key,
                     count(*) FILTER (WHERE cert.id IS NULL AND secret.id IS NOT NULL)::int AS only_key,
                     count(*) FILTER (WHERE cert.id IS NULL AND secret.id IS NULL)::int AS neither
              FROM certificate_authorities ca
              LEFT JOIN certificate_authority_certs cert ON cert."caId" = ca.id
              LEFT JOIN certificate_authority_secret secret ON secret."caId" = ca.id`,
        row: { with_certificate: 40, without_its_key: 0, only_key: 50_000, neither: 50_000 },
      },
      {
        name: "certificates of every active authority",
        sql: `SELECT count(*)::int AS certificates, count(DISTINCT "caId")::int AS authorities FROM certificates`,
        row: { certificates: 1000, authorities: 40 },
      },
    ],
    nonsense: {
      "the certificate of one authority for all": `UPDATE certificates SET "caCertId" = (SELECT id FROM certificate_authority_certs ORDER BY id LIMIT 1)`,
      "the key of one authority for all": `UPDATE certificate_authority_certs SET "caSecretId" = (SELECT id FROM certificate_authority_secret ORDER BY id LIMIT 1)`,
      "versions that start at 0": `UPDATE certificate_authority_certs SET version = version - 1`,
      "authorities without an active certificate": `UPDATE certificate_authorities SET "activeCaCertId" = NULL`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
