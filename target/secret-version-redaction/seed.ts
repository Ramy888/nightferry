import { fill, idSql } from "../seeding.ts";
import { TableName } from "../tables.ts";

export const USERS = 20;
export const FOLDERS = 50;
export const VERSIONS = 5;

/** The number of the secret that version number `g` belongs to. */
const SECRET = `((g - 1) / ${VERSIONS} + 1)`;
const folderOf = (secret: string): string => idSql("folder", `${secret} % ${FOLDERS} + 1`);
const cipherText = (kind: string): string => `decode(md5('${kind}-' || g) || md5('${kind}-tag-' || g), 'hex')`;

/** Fills the slice with `rows` secret versions: five of every secret, all written by users. */
export const seed = (url: string, rows: number): Promise<void> =>
  fill(url, [
    [`INSERT INTO "${TableName.Users}" ("id") SELECT ${idSql("user", "g")} FROM generate_series(1, $1::int) AS g`, USERS],
    [
      `INSERT INTO "${TableName.SecretV2}" ("id", "version", "key", "encryptedValue", "folderId")
       SELECT ${idSql("secret", "g")}, ${VERSIONS}, 'API_KEY_' || g, ${cipherText("value")}, ${folderOf("g")}
       FROM generate_series(1, $1::int) AS g`,
      Math.ceil(rows / VERSIONS),
    ],
    [
      `INSERT INTO "${TableName.SecretVersionV2}"
         ("id", "secretId", "folderId", "version", "key", "encryptedValue", "metadata", "userActorId", "actorType", "createdAt")
       SELECT ${idSql("version", "g")}, ${idSql("secret", SECRET)}, ${folderOf(SECRET)}, (g - 1) % ${VERSIONS} + 1,
              'API_KEY_' || ${SECRET}, ${cipherText("version")},
              CASE WHEN g % 7 = 0 THEN '[{"key": "owner", "value": "platform"}]'::jsonb END,
              ${idSql("user", `g % ${USERS} + 1`)}, 'user', TIMESTAMPTZ '2026-01-01' + g * INTERVAL '1 second'
       FROM generate_series(1, $1::int) AS g`,
      rows,
    ],
  ]);
