import { errorCode, messageOf } from "../rehearsal/db.ts";

const SQLSTATE = /^[0-9A-Z]{5}$/;
const LOST_SOCKET = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "ENOTFOUND", "EHOSTUNREACH"]);
const LOST_CLIENT = /connection terminated|connection ended|not queryable/i;

/** True for a code that says the server or the connection went away, which judges no migration. */
export const isLostCode = (code: string): boolean => code.startsWith("08") || code.startsWith("57P") || LOST_SOCKET.has(code);

export function isLostConnection(error: unknown): boolean {
  const code = errorCode(error);
  return code === undefined ? LOST_CLIENT.test(messageOf(error)) : isLostCode(code);
}

/** The SQLSTATE of an error Postgres answered a statement with; undefined for every other error. */
export function sqlstateOf(error: unknown): string | undefined {
  const code = errorCode(error);
  return code !== undefined && SQLSTATE.test(code) && !isLostCode(code) ? code : undefined;
}
