import type { WriteStatement } from "../rehearsal/writers.ts";

export interface AgreeQuery {
  /** What must hold, as it is named in a reason. */
  name: string;
  /** Returns one row with one number: how many rows break it. */
  sql: string;
}

export interface Target {
  name: string;
  /** Folder relative to the repository root; `seed.ts` sits beside it. */
  migrations: string;
  /** The last migration applied before the night. */
  before: string;
  /** The migration under judgement. */
  migration: string;
  seed: (url: string, rows: number) => Promise<void>;
  rows: number;
  /** What the running app sends. */
  oldWriters: WriteStatement[];
  /** What the next release of the app sends. Listed so that each write finds a row after the ones before it. */
  newWriters: WriteStatement[];
  agree: AgreeQuery[];
}

export const DEFAULT_ROWS = 1_000_000;
