import { createHash } from "node:crypto";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { TableName } from "../secret-tables.ts";
import { idOf } from "../seeding.ts";
import { insertInto, type Row } from "../statements.ts";
import { updateVersioned } from "../versioned-update.ts";
import { FOLDERS } from "./seed.ts";

const POOL = 100;

// The seed makes number 1 of every ten a shared secret.
const sharedSecret = (n: number): number => (n % POOL) * 10 + 1;
const folderOf = (secret: number): string => idOf("folder", (secret % FOLDERS) + 1);

const sha256 = (text: string) => createHash("sha256").update(text);
const cipherText = (text: string): string => sha256(text).digest("base64");

const comment = (n: number): Row => ({
  secretCommentCiphertext: cipherText(`comment-${n}`),
  secretCommentTag: cipherText(`commentTag-${n}`),
  secretCommentIV: cipherText(`commentIV-${n}`),
});

const value = (n: number): Row => ({
  secretValueIV: cipherText(`newValueIV-${n}`),
  secretValueTag: cipherText(`newValueTag-${n}`),
  secretValueCiphertext: cipherText(`newValue-${n}`),
});

export const oldWriters: WriteStatement[] = [
  // secret-fns.ts, fnSecretBulkInsert (secretDAL.insertMany), as createSecret in secret-service.ts calls it.
  insertInto("create-secret", TableName.Secret, (n) => ({
    ...comment(n),
    ...value(n),
    version: 1,
    type: "shared",
    userId: null,
    folderId: folderOf(n),
    secretBlindIndex: sha256(`createdBlindIndex-${n}`).digest("hex"),
    secretKeyCiphertext: cipherText(`newKey-${n}`),
    secretKeyIV: cipherText(`newKeyIV-${n}`),
    secretKeyTag: cipherText(`newKeyTag-${n}`),
    skipMultilineEncoding: false,
    algorithm: "aes-256-gcm",
    keyEncoding: "utf8",
  })),
  // secret-dal.ts, bulkUpdate, as updateSecret in secret-service.ts calls it through fnSecretBulkUpdate.
  updateVersioned(
    "update-secret",
    TableName.Secret,
    (n) => ({
      type: "shared",
      ...comment(n),
      ...value(n),
      skipMultilineEncoding: false,
      secretBlindIndex: sha256(`blindIndex-${sharedSecret(n)}`).digest("hex"),
    }),
    (n) => ({ id: idOf("secret", sharedSecret(n)), folderId: folderOf(sharedSecret(n)) }),
  ),
];

// The release that brings the migration changes nothing else.
export const newWriters: WriteStatement[] = oldWriters;
