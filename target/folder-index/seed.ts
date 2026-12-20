import { TableName } from "../secret-tables.ts";
import { fill, idSql, insertRows } from "../seeding.ts";

/** Folders 1 to 50 are the roots of as many environments, and folder number `g + 50` is in the environment of folder `g`. */
export const ENVIRONMENTS = 50;
const CHILDREN = 8;

const ENVIRONMENT = `((g - 1) % ${ENVIRONMENTS} + 1)`;
/** The place of a folder in the tree of its environment; place 0 is the root. */
const PLACE = `((g - 1) / ${ENVIRONMENTS})`;
const PARENT = `((${PLACE} - 1) / ${CHILDREN} * ${ENVIRONMENTS} + ${ENVIRONMENT})`;

const FOLDERS = insertRows(TableName.SecretFolder, {
  id: idSql("folder", "g"),
  name: `CASE WHEN ${PLACE} = 0 THEN 'root' ELSE 'service-' || ${PLACE} END`,
  envId: idSql("environment", ENVIRONMENT),
  parentId: `CASE WHEN ${PLACE} > 0 THEN ${idSql("folder", PARENT)} END`,
  description: `CASE WHEN ${PLACE} % 5 = 1 THEN 'Secrets of service ' || ${PLACE} END`,
});

/** Fills the slice with `rows` folders: a tree in each of 50 environments, with up to eight folders in a folder. */
export const seed = (url: string, rows: number): Promise<void> =>
  fill(url, [
    [insertRows(TableName.Environment, { id: idSql("environment", "g") }), ENVIRONMENTS],
    [FOLDERS, rows],
  ]);
