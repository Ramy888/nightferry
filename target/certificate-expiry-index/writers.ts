import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { importedCertificate, revocation } from "../certificate-slice.ts";
import { idOf } from "../seeding.ts";
import { insertInto, updateByFilter } from "../statements.ts";
import { TableName } from "../tables.ts";

const POOL = 100;

export const oldWriters: WriteStatement[] = [
  // certificate-service.ts, importCert (certificateDAL.create).
  insertInto("import-certificate", TableName.Certificate, importedCertificate),
  // certificate-service.ts, revokeCert (certificateDAL.update by id).
  updateByFilter("revoke-certificate", TableName.Certificate, revocation, (n) => idOf("certificate", (n % POOL) + 1)),
];

// The sources of the next release have the same writes, and none to the new table.
export const newWriters: WriteStatement[] = oldWriters;
