import type { Knex } from "knex";
import { alterOnline, rejectRows } from "../online.ts";

export const config = { transaction: false };

// Only when no server of the old release is left: without these triggers it can neither issue nor import a certificate.
// Each DROP TRIGGER takes ACCESS EXCLUSIVE on one table and changes only the catalog. No table or column goes.
export async function up(knex: Knex): Promise<void> {
  await rejectRows(
    knex,
    "an empty key still stands in for the key of an authority",
    `SELECT count(*) AS n FROM "certificate_authority_secret" WHERE "encryptedPrivateKey" = ''::bytea`,
  );
  await alterOnline(knex, {
    tables: ["certificate_authority_certs"],
    statements: [
      `DROP TRIGGER IF EXISTS ca_version_fill_cert ON "certificate_authority_certs"`,
      `DROP TRIGGER IF EXISTS ca_version_stand_in_key ON "certificate_authority_certs"`,
      `DROP TRIGGER IF EXISTS ca_version_activate ON "certificate_authority_certs"`,
    ],
  });
  await alterOnline(knex, {
    tables: ["certificate_authority_secret"],
    statements: [`DROP TRIGGER IF EXISTS ca_version_adopt_key ON "certificate_authority_secret"`],
  });
  await alterOnline(knex, {
    tables: ["certificates"],
    statements: [`DROP TRIGGER IF EXISTS ca_version_fill_issued ON "certificates"`],
  });
  await knex.raw(`
    DROP FUNCTION IF EXISTS
      ca_version_fill_cert(), ca_version_stand_in_key(), ca_version_activate(), ca_version_adopt_key(), ca_version_fill_issued()`);
}

export async function down(): Promise<void> {
  throw new Error("to bring the triggers back, run `up` of 20240802181856 and 20240802181858 again");
}
