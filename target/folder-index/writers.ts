import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { TableName } from "../secret-tables.ts";
import { idOf } from "../seeding.ts";
import { insertInto, type Row } from "../statements.ts";
import { updateVersioned } from "../versioned-update.ts";
import { ENVIRONMENTS } from "./seed.ts";

/** An environment and its root folder, which have the same number. */
function inRoot(n: number): Row {
  const number = (n % ENVIRONMENTS) + 1;
  return { envId: idOf("environment", number), parentId: idOf("folder", number) };
}

export const oldWriters: WriteStatement[] = [
  // secret-folder-service.ts, createFolder (folderDAL.create).
  insertInto("create-folder", TableName.SecretFolder, (n) => ({
    ...inRoot(n),
    name: `created-${n}`,
    version: 1,
    description: `Created by writer ${n}`,
  })),
  // secret-folder-dal.ts, update, as updateFolder in secret-folder-service.ts calls it.
  updateVersioned(
    "update-folder",
    TableName.SecretFolder,
    (n) => ({ name: `renamed-${n}`, description: `Renamed by writer ${n}` }),
    (n) => {
      const { envId, parentId } = inRoot(n);
      return { envId, id: idOf("folder", (n % ENVIRONMENTS) + 1 + ENVIRONMENTS), parentId, isReserved: false };
    },
  ),
];

// The next release changes how folders are read, which the index serves, and no write.
export const newWriters: WriteStatement[] = oldWriters;
