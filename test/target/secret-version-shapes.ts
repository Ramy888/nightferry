import type { Knex } from "knex";
import { filled, on, type Slice } from "./slice-contract.ts";

const VERSIONS = "secret_versions_v2";
export const CREATED = filled(
  ...["skipMultilineEncoding", "type", "key", "userId", "encryptedComment", "version", "encryptedValue", "folderId", "secretId"],
);

export const insertVersion = (db: Knex, row: Record<string, number>) => on(db, VERSIONS).insert([row]);

/** What creating and updating a secret asks of Knex, with the columns that name the actor. */
export const secretQueries = (db: Knex, actor: Record<string, number> = {}): Knex.QueryBuilder[] => [
  insertVersion(db, { ...CREATED, ...actor }),
  on(db, "secrets_v2")
    .where({ id: 1, folderId: 1 })
    .update(filled("skipMultilineEncoding", "key", "encryptedComment", "encryptedValue"))
    .increment("version", 1),
  insertVersion(db, { ...CREATED, ...filled("metadata", "reminderNote", "reminderRepeatDays"), ...actor }),
];

export const secretShapes: Slice["shapes"] = [
  {
    name: "five versions of every secret, in the secret's folder",
    sql: `SELECT count(*)::int AS versions, count(DISTINCT s.id)::int AS secrets, count(DISTINCT v."folderId")::int AS folders,
                 max(v.version) AS latest, count(*) FILTER (WHERE v."folderId" <> s."folderId" OR v.key <> s.key)::int AS misplaced
          FROM secret_versions_v2 v JOIN secrets_v2 s ON s.id = v."secretId"`,
    row: { versions: 1000, secrets: 200, folders: 50, latest: 5, misplaced: 0 },
  },
];
