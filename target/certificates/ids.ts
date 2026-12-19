import * as seeding from "../seeding.ts";

export const PROJECTS = 50;
export const AUTHORITIES = 20;
export const TEMPLATES = 5;
/** The writers revoke and update among the first rows of each kind, so they exist in any seed of 1,000 rows or more. */
export const CERTIFICATE_POOL = 100;
export const CONFIG_POOL = 100;

export type Kind = "project" | "authority" | "authorityCert" | "template" | "certificate" | "config" | "profile";

/** The shared ids, for the kinds of this slice only. */
export const idOf: (kind: Kind, n: number) => string = seeding.idOf;
export const idSql: (kind: Kind, expression: string) => string = seeding.idSql;
