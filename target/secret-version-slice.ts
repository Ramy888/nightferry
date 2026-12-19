import { createHash } from "node:crypto";
import type { Knex } from "knex";
import type { WriteStatement } from "../src/rehearsal/writers.ts";
import { up as createLaterTables } from "./secret-version-redaction/migrations/20260205000000_base.ts";
import { FOLDERS, USERS, VERSIONS } from "./secret-version-redaction/seed.ts";
import { oldWriters as laterWriters, POOL } from "./secret-version-redaction/writers.ts";
import { fill, idOf, idSql, insertRows } from "./seeding.ts";
import { insertInto, type Row } from "./statements.ts";
import { TableName } from "./tables.ts";

/** The tables as `secret-version-redaction` starts from them, less what says who wrote a version: that came in March 2025. */
export async function createSecretTables(knex: Knex): Promise<void> {
  await createLaterTables(knex);
  await knex.schema.alterTable(TableName.SecretVersionV2, (t) => {
    t.dropColumns("userActorId", "identityActorId", "actorType");
  });
}

const SECRET = `((g - 1) / ${VERSIONS} + 1)`;
const folder = (secret: string): string => idSql("folder", `${secret} % ${FOLDERS} + 1`);

const SECRETS = insertRows(TableName.SecretV2, {
  id: idSql("secret", "g"),
  folderId: folder("g"),
  key: "'API_KEY_' || g",
  version: String(VERSIONS),
  encryptedValue: "sha256(('value-' || g)::bytea)",
});

const SECRET_VERSIONS = insertRows(TableName.SecretVersionV2, {
  id: idSql("version", "g"),
  secretId: idSql("secret", SECRET),
  folderId: folder(SECRET),
  key: `'API_KEY_' || ${SECRET}`,
  version: `(g - 1) % ${VERSIONS} + 1`,
  encryptedValue: "sha256(('version-' || g)::bytea)",
  createdAt: "TIMESTAMPTZ '2024-01-01' + g * INTERVAL '1 second'",
});

/** Fills the slice with `rows` secret versions, five of every secret, and the users and identities that may write more. */
export const seed = (url: string, rows: number): Promise<void> =>
  fill(url, [
    [insertRows(TableName.Users, { id: idSql("user", "g") }), USERS],
    [insertRows(TableName.Identity, { id: idSql("identity", "g") }), USERS],
    [SECRETS, Math.ceil(rows / VERSIONS)],
    [SECRET_VERSIONS, rows],
  ]);

const secretNumber = (n: number): number => (n % POOL) + 1;
const encrypted = (text: string): Buffer => createHash("sha256").update(text).digest();

const content = (n: number): Row => ({
  folderId: idOf("folder", (secretNumber(n) % FOLDERS) + 1),
  key: `API_KEY_${secretNumber(n)}`,
  type: "shared",
  userId: null,
  encryptedValue: encrypted(`value-${n}`),
  encryptedComment: encrypted(`comment-${n}`),
  skipMultilineEncoding: false,
});

/** The first version of a new secret. `createSecret` leaves the reminder and the metadata undefined, so they are left out. */
export const firstVersion = (n: number): Row => ({ ...content(n), version: 1, secretId: idOf("createdSecret", n) });

/** The next version of a seeded secret. It repeats the whole row of the secret, so what that lacks is written as null. */
const nextVersion = (n: number): Row => ({
  ...content(n),
  version: VERSIONS + n,
  secretId: idOf("secret", secretNumber(n)),
  metadata: null,
  reminderNote: null,
  reminderRepeatDays: null,
});

/** What creating and updating a secret sends, with the columns that name the actor in a release that has them. */
export const secretWriters = (actor: (n: number) => Row = () => ({})): WriteStatement[] => [
  // secret-v2-bridge-fns.ts, fnSecretBulkInsert (secretVersionDAL.insertMany), as createSecret calls it.
  insertInto("create-secret-version", TableName.SecretVersionV2, (n) => ({ ...firstVersion(n), ...actor(n) })),
  // secret-v2-bridge-dal.ts, bulkUpdate, as updateSecret calls it through fnSecretBulkUpdate, the same in every release.
  ...laterWriters.filter(({ name }) => name === "update-secret"),
  // secret-v2-bridge-fns.ts, fnSecretBulkUpdate (secretVersionDAL.insertMany).
  insertInto("update-secret-version", TableName.SecretVersionV2, (n) => ({ ...nextVersion(n), ...actor(n) })),
];
