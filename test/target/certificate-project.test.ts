import type { Knex } from "knex";
import { afterAll, beforeAll, describe, it } from "vitest";
import { certificateProject } from "../../target/certificate-project/target.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";

const IMPORTED = filled(
  ...["status", "friendlyName", "commonName", "altNames", "serialNumber", "notBefore", "notAfter", "keyUsages", "extendedKeyUsages"],
);
const ISSUED = { ...IMPORTED, ...filled("caId", "caCertId", "certificateTemplateId") };

const insert = (db: Knex, row: Record<string, number>) => on(db, "certificates").insert(row);
const revoke = (db: Knex) =>
  on(db, "certificates")
    .where((b) => void b.where({ id: 1 }))
    .update(filled("status", "revokedAt", "revocationReason"));

describe("certificate-project", () => {
  const { prepare, cleanUp, checks } = sliceChecks(certificateProject, {
    rows: 1000,
    oldQueries: (db) => [insert(db, ISSUED), revoke(db)],
    newQueries: (db) => [insert(db, { ...ISSUED, projectId: 1 }), insert(db, { ...IMPORTED, projectId: 1 }), revoke(db)],
    shapes: [
      {
        name: "certificates of several authorities and projects",
        sql: `SELECT count(*)::int AS certificates, count(DISTINCT ca.id)::int AS authorities, count(DISTINCT ca."projectId")::int AS projects
              FROM certificates c JOIN certificate_authorities ca ON ca.id = c."caId"`,
        row: { certificates: 1000, authorities: 40, projects: 20 },
      },
    ],
    nonsense: {
      "one project for all": `UPDATE certificates SET "projectId" = (SELECT min(id) FROM projects)`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});
