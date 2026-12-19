import { createHash } from "node:crypto";

export const PROJECTS = 50;
export const AUTHORITIES = 20;
export const TEMPLATES = 5;
/** The writers revoke and update among the first rows of each kind, so they exist in any seed of 1,000 rows or more. */
export const CERTIFICATE_POOL = 100;
export const CONFIG_POOL = 100;

export type Kind = "project" | "authority" | "authorityCert" | "template" | "certificate" | "config" | "profile";

/** The id the seed gives row number `n` of a kind: its md5 as a uuid, so a writer names a row without a lookup. */
export function idOf(kind: Kind, n: number): string {
  const hex = createHash("md5").update(`${kind}-${n}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The same id as SQL, for a column of numbers. */
export const idSql = (kind: Kind, expression: string): string => `(md5('${kind}-' || (${expression}))::uuid)`;
