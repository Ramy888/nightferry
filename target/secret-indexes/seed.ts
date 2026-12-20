import { TableName } from "../secret-tables.ts";
import { fill, idSql, insertRows } from "../seeding.ts";

// No factor in common with 10: otherwise moving every tenth secret to its neighbour's folder leaves some folders empty.
export const FOLDERS = 49;
const USERS = 20;

// Every tenth secret is one user's own value for the shared secret before it, in the same folder and under the same key.
const PERSONAL = "g % 10 = 0";
const SHARED = `(CASE WHEN ${PERSONAL} THEN g - 1 ELSE g END)`;

const hash = (kind: string, number: string, encoding: string): string =>
  `encode(sha256(convert_to('${kind}-' || ${number}, 'UTF8')), '${encoding}')`;

const SECRETS = insertRows(TableName.Secret, {
  id: idSql("secret", "g"),
  type: `CASE WHEN ${PERSONAL} THEN 'personal' ELSE 'shared' END`,
  userId: `CASE WHEN ${PERSONAL} THEN ${idSql("user", `g / 10 % ${USERS} + 1`)} END`,
  folderId: idSql("folder", `${SHARED} % ${FOLDERS} + 1`),
  secretBlindIndex: hash("blindIndex", SHARED, "hex"),
  secretKeyCiphertext: hash("key", SHARED, "base64"),
  secretKeyIV: hash("keyIV", "g", "base64"),
  secretKeyTag: hash("keyTag", "g", "base64"),
  secretValueCiphertext: hash("value", "g", "base64"),
  secretValueIV: hash("valueIV", "g", "base64"),
  secretValueTag: hash("valueTag", "g", "base64"),
});

/** Fills the slice with `rows` secrets in 49 folders, one in ten of them personal. */
export const seed = (url: string, rows: number): Promise<void> =>
  fill(url, [
    [insertRows(TableName.Users, { id: idSql("user", "g") }), USERS],
    [insertRows(TableName.SecretFolder, { id: idSql("folder", "g") }), FOLDERS],
    [SECRETS, rows],
  ]);
