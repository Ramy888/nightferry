import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { USERS } from "../secret-version-redaction/seed.ts";
import { firstVersion, secretWriters } from "../secret-version-slice.ts";
import { idOf } from "../seeding.ts";
import { insertInto } from "../statements.ts";
import { TableName } from "../tables.ts";

const one = (kind: string, n: number): string => idOf(kind, (n % USERS) + 1);

export const oldWriters: WriteStatement[] = secretWriters();

export const newWriters: WriteStatement[] = [
  ...secretWriters((n) => ({ userActorId: one("user", n), actorType: "user" })),
  // secret-v2-bridge-fns.ts, fnSecretBulkInsert (secretVersionDAL.insertMany), when the actor is not a user.
  insertInto("create-secret-version-as-identity", TableName.SecretVersionV2, (n) => ({
    ...firstVersion(n),
    identityActorId: one("identity", n),
    actorType: "identity",
  })),
];
