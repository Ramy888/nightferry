import type { Knex } from "knex";
import { filled, on } from "./slice-contract.ts";

export const EARLY_COLUMNS = ["status", "friendlyName", "commonName", "altNames", "serialNumber", "notBefore", "notAfter"];

/** What an import of 2026 sends. */
export const IMPORTED_COLUMNS = [
  ...[...EARLY_COLUMNS, "keyUsages", "extendedKeyUsages", "projectId", "subjectOrganization", "subjectOrganizationalUnit"],
  ...["subjectCountry", "subjectState", "subjectLocality", "fingerprintSha256", "fingerprintSha1", "isCA", "pathLength"],
];

export const insert = (db: Knex, table: string, columns: string[]): Knex.QueryBuilder => on(db, table).insert(filled(...columns));

export const updateById = (db: Knex, table: string, columns: string[]): Knex.QueryBuilder =>
  on(db, table)
    .where({ id: 1 })
    .update(filled(...columns));

/** An update whose filter a DAL's `update` builds in a callback. */
export const updateByFilter = (db: Knex, table: string, columns: string[]): Knex.QueryBuilder =>
  on(db, table)
    .where((b) => void b.where({ id: 1 }))
    .update(filled(...columns));

export const revoke = (db: Knex): Knex.QueryBuilder => updateByFilter(db, "certificates", ["status", "revokedAt", "revocationReason"]);
