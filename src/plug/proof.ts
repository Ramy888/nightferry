import type { Client } from "pg";

export const PROOF_SQL = {
  nights:
    "SELECT n.night, n.ended, min(b.batch) AS first, max(b.batch) AS last, count(b.batch)::int AS batches " +
    "FROM plug_nights n LEFT JOIN plug_batches b USING (night) GROUP BY n.night, n.ended ORDER BY n.night",
  written:
    "SELECT count(DISTINCT row_id)::int AS rows, (SELECT missing FROM plug_seed) AS expected FROM plug_writes",
  twice:
    "SELECT count(*)::int AS n FROM (SELECT row_id FROM plug_writes GROUP BY row_id HAVING count(*) > 1) AS twice",
  missing: `SELECT count(*)::int AS n FROM event_outbox WHERE "eventId" IS NULL`,
  writers:
    "SELECT coalesce(sum(attempts), 0)::int AS attempts, coalesce(sum(errors), 0)::int AS errors, " +
    "string_agg(nullif(codes, ''), ', ') AS codes, coalesce(bool_and(finished), false) AS finished FROM plug_writers",
} as const;

export interface NightRow {
  night: number;
  /** "finished", the signal that ended it, "exit N", or null when nobody saw it end. */
  ended: string | null;
  first: number | null;
  last: number | null;
  batches: number;
}

export interface Evidence {
  nights: NightRow[];
  written: { rows: number; expected: number };
  twice: number;
  missing: number;
  writers: { attempts: number; errors: number; codes: string | null; finished: boolean };
}

export interface Claim {
  name: string;
  value: string;
  holds: boolean;
  sql: string;
}

async function one<T extends object>(client: Client, sql: string): Promise<T> {
  const { rows } = await client.query<T>(sql);
  const row = rows[0];
  if (row === undefined) throw new Error(`no answer to: ${sql}`);
  return row;
}

export async function readEvidence(client: Client): Promise<Evidence> {
  const { rows: nights } = await client.query<NightRow>(PROOF_SQL.nights);
  return {
    nights,
    written: await one(client, PROOF_SQL.written),
    twice: (await one<{ n: number }>(client, PROOF_SQL.twice)).n,
    missing: (await one<{ n: number }>(client, PROOF_SQL.missing)).n,
    writers: await one(client, PROOF_SQL.writers),
  };
}

const batchesOf = (nights: readonly NightRow[]): number => nights.reduce((sum, night) => sum + night.batches, 0);

/** Splits the nights at the last kill that had batches on both sides, or else at the last kill. */
function splitAtKill(nights: readonly NightRow[]): { before: NightRow[]; after: NightRow[] } {
  const splits = nights.flatMap((night, index) =>
    night.ended === "SIGKILL" ? [{ before: nights.slice(0, index + 1), after: nights.slice(index + 1) }] : [],
  );
  const useful = splits.findLast(({ before, after }) => batchesOf(before) > 0 && batchesOf(after) > 0);
  return useful ?? splits.at(-1) ?? { before: [], after: [] };
}

interface Resumption {
  first: number;
  expected: number;
}

/** Where each night after the first one with batches began, and where it should have: one batch after the last committed. */
function resumptions(nights: readonly NightRow[]): Resumption[] {
  const found: Resumption[] = [];
  let last: number | undefined;
  for (const night of nights) {
    if (night.first === null || night.last === null) continue;
    if (last !== undefined) found.push({ first: night.first, expected: last + 1 });
    last = night.last;
  }
  return found;
}

const describeResumption = ({ first, expected }: Resumption): string =>
  first === expected ? `batch ${first}` : `batch ${first} instead of batch ${expected}`;

function writersValue({ attempts, errors, codes, finished }: Evidence["writers"]): string {
  const unfinished = finished ? "" : "; the count is not complete, the program that ran the writers was cut off";
  return `${errors}${codes ? ` (${codes})` : ""} in ${attempts} writes (must be 0)${unfinished}`;
}

export function prove({ nights, written, twice, missing, writers }: Evidence): Claim[] {
  const { before, after } = splitAtKill(nights);
  const resumed = resumptions(nights);
  const ended = nights.at(-1)?.ended ?? "unknown";
  const kills = nights.filter((night) => night.ended === "SIGKILL").length;
  const sql = PROOF_SQL.nights;
  return [
    { name: "nights cut off by kill -9", value: String(kills), holds: kills > 0, sql },
    { name: "batches before the kill", value: String(batchesOf(before)), holds: batchesOf(before) > 0, sql },
    { name: "batches after the kill", value: String(batchesOf(after)), holds: batchesOf(after) > 0, sql },
    {
      name: "resumed at",
      value: resumed.map(describeResumption).join(", ") || "no batch",
      holds: resumed.length > 0 && resumed.every(({ first, expected }) => first === expected),
      sql,
    },
    { name: "how the last night ended", value: ended, holds: ended === "finished", sql },
    {
      name: "rows written by the backfill",
      value: `${written.rows} of the ${written.expected} that had no eventId`,
      holds: written.expected > 0 && written.rows === written.expected,
      sql: PROOF_SQL.written,
    },
    { name: "rows written more than once", value: `${twice} (must be 0)`, holds: twice === 0, sql: PROOF_SQL.twice },
    { name: "rows still without an eventId", value: `${missing} (must be 0)`, holds: missing === 0, sql: PROOF_SQL.missing },
    {
      name: "errors of the app's writers",
      value: writersValue(writers),
      holds: writers.finished && writers.attempts > 0 && writers.errors === 0,
      sql: PROOF_SQL.writers,
    },
  ];
}
