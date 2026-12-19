import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { errorCode, messageOf } from "../rehearsal/db.ts";
import { OWN_ROOT } from "./template.ts";

const CHECKOUT = resolve(OWN_ROOT);
const STATE = join(CHECKOUT, ".nightferry");
const RUNS = join(CHECKOUT, "runs");

/** Where `path` really leads, also when its last parts do not exist yet. */
function followLinks(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) throw new Error(`${path} is a link to something that does not exist`);
    return join(followLinks(dirname(path)), basename(path));
  }
}

/** The path with its links followed. Throws when it is not below one of the folders, before or after following them. */
function confine(option: string, text: string, folder: string, other = folder): string {
  const allowed = folder === other ? folder : `${folder} or ${other}`;
  const path = resolve(text);
  if (!path.startsWith(folder + sep) && !path.startsWith(other + sep)) throw new Error(`${option} must be below ${allowed}`);
  let actual: string;
  try {
    actual = followLinks(path);
  } catch (error) {
    throw new Error(`${option} cannot be used: ${messageOf(error)}`);
  }
  if (!actual.startsWith(folder + sep) && !actual.startsWith(other + sep)) {
    throw new Error(`${option} leads through a link to a place that is not below ${allowed}`);
  }
  return actual;
}

/** The checked path of a result of the judge. */
export function resultFile(option: string, text: string): string {
  const file = confine(option, text, STATE, RUNS);
  if (!file.endsWith(".json")) throw new Error(`${option} must be a .json file`);
  return file;
}

/** The checked path of the checkout to judge, whose migrations are run. */
export function judgedRoot(text: string): string {
  if (resolve(text) === CHECKOUT) return CHECKOUT;
  return confine("--root", text, STATE);
}
