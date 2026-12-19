import { createHash } from "node:crypto";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { idOf } from "../seeding.ts";
import { insertInto, updateById, type Row } from "../statements.ts";
import { TableName } from "../tables.ts";
import { FOLDERS, USERS, VERSIONS } from "./seed.ts";

export const POOL = 100;

const secretNumber = (n: number): number => (n % POOL) + 1;
const folderOf = (n: number): string => idOf("folder", (secretNumber(n) % FOLDERS) + 1);
const userOf = (n: number): string => idOf("user", (n % USERS) + 1);
const cipherText = (text: string): Buffer => createHash("sha256").update(text).digest();

/** What both services store of a secret. A column they leave undefined is left out: Knex would write DEFAULT for it. */
const version = (n: number): Row => ({
  skipMultilineEncoding: false,
  type: "shared",
  key: `API_KEY_${secretNumber(n)}`,
  userId: null,
  encryptedComment: cipherText(`comment-${n}`),
  encryptedValue: cipherText(`value-${n}`),
  metadata: JSON.stringify([{ key: "owner", value: "platform" }]),
  folderId: folderOf(n),
  userActorId: userOf(n),
  actorType: "user",
});

const created = (n: number): Row => ({ ...version(n), version: 1, secretId: idOf("createdSecret", n) });

export const oldWriters: WriteStatement[] = [
  // secret-v2-bridge-fns.ts, fnSecretBulkInsert (secretVersionDAL.insertMany), as createSecret calls it.
  insertInto("create-secret-version", TableName.SecretVersionV2, created),
  {
    // secret-v2-bridge-dal.ts, bulkUpdate, as updateSecret calls it through fnSecretBulkUpdate. Versions are never updated
    // in this release; this is the update that precedes the insert of one.
    name: "update-secret",
    sql: `update "${TableName.SecretV2}" set "skipMultilineEncoding" = $1, "key" = $2, "encryptedComment" = $3, "encryptedValue" = $4, "version" = "version" + $5 where "id" = $6 and "folderId" = $7 returning *`,
    params: (n) => [
      ...[false, `API_KEY_${secretNumber(n)}`, cipherText(`comment-${n}`), cipherText(`value-${n}`), 1],
      ...[idOf("secret", secretNumber(n)), folderOf(n)],
    ],
  },
  // secret-v2-bridge-fns.ts, fnSecretBulkUpdate (secretVersionDAL.insertMany).
  insertInto("update-secret-version", TableName.SecretVersionV2, (n) => ({
    ...version(n),
    version: VERSIONS + n,
    secretId: idOf("secret", secretNumber(n)),
  })),
];

export const newWriters: WriteStatement[] = [
  // Without a parent version, which only a replicated secret has, the next release sends the same.
  ...oldWriters,
  // secret-v2-bridge-fns.ts, fnSecretBulkInsert (secretVersionDAL.insertMany) with a `parentSecretVersionId`.
  insertInto("replicate-secret-version", TableName.SecretVersionV2, (n) => ({
    ...created(n),
    parentVersionId: idOf("version", secretNumber(n) * VERSIONS),
  })),
  // secret-v2-bridge-service.ts, redactSecretVersionValue (secretVersionDAL.updateById), on the first version of a secret.
  updateById(
    "redact-secret-version",
    TableName.SecretVersionV2,
    (n) => ({ encryptedValue: cipherText(""), isRedacted: true, redactedAt: new Date(), redactedByUserId: userOf(n) }),
    (n) => idOf("version", (n % POOL) * VERSIONS + 1),
  ),
];
