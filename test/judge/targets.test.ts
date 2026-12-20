import { knex } from "knex";
import { describe, expect, it } from "vitest";
import { nextCertificateWriters } from "../../target/certificates/writers.ts";
import { targets } from "../../target/targets.ts";

describe("targets", () => {
  it("are registered by name", () => {
    expect([...targets.keys()]).toEqual([
      "certificates",
      "event-outbox",
      "certificate-order-id",
      "token-auth-method",
      "certificate-project",
      "secret-version-redaction",
      "secret-version-actor",
      "token-sub-organization",
      "certificate-request-index",
      "secret-version-folder-index",
      "certificate-ca-version",
      "certificate-expiry-index",
      "certificate-key-usages",
      "certificate-null-usages",
      "certificate-policy-rename",
      "folder-index",
      "metadata-certificate",
      "secret-indexes",
      "token-indexes",
      "user-email-case",
    ]);
  });
});

const filled = (...columns: string[]) => Object.fromEntries(columns.map((column) => [column, 1]));

describe("nextCertificateWriters", () => {
  it("send the SQL Knex generates for upstream's writes, with as many values as it binds", async () => {
    const db = knex({ client: "pg" });
    const issued = filled(
      ...["caId", "caCertId", "certificateTemplateId", "status", "friendlyName", "commonName", "altNames", "serialNumber"],
      ...["notBefore", "notAfter", "keyUsages", "extendedKeyUsages", "projectId", "keyAlgorithm", "signatureAlgorithm"],
    );
    // The declared row types are the running release's, which lack the next one's columns.
    const untyped = (table: string) => db(table);
    const certificates = () => untyped("certificates");
    const configs = () => untyped("pki_api_enrollment_configs");
    const statements = [
      certificates().insert(issued),
      certificates().where({ id: 1 }).update(filled("profileId", "renewBeforeDays")),
      certificates()
        .where((b) => void b.where({ id: 1 }))
        .update(filled("status", "revokedAt", "revocationReason")),
      configs().insert(filled("autoRenew", "renewBeforeDays")),
      configs().where({ id: 1 }).update(filled("autoRenew", "renewBeforeDays")),
    ].map((query) => query.returning("*").toSQL().toNative());

    expect(nextCertificateWriters.map(({ sql }) => sql)).toEqual(statements.map(({ sql }) => sql));
    expect(nextCertificateWriters.map(({ params }) => params!(1).length)).toEqual(statements.map(({ bindings }) => bindings.length));
    await db.destroy();
  });
});
