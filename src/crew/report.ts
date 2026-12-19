import { findingText, sentBackFor } from "./desk.ts";
import type { Desk, Past } from "./desk.ts";
import type { Judged } from "./evidence.ts";
import { migrationFile } from "./brief.ts";
import { brief, bullets, clip } from "./text.ts";

const MAX_REASONS = 20;

export const ms = (value: number): string => `${Math.round(value)} ms`;

function roundLine(entry: Past): string {
  const back = sentBackFor(entry);
  const what = back ? `sent back by ${back.by}: ${brief(back.reasons)}` : "passed the re-rehearsal";
  return `Round ${entry.round} (${entry.sha.slice(0, 8)}): ${what.replaceAll("\n", " ")}`;
}

export interface ReportOptions {
  desk: Desk;
  original: Judged;
  judged: Judged;
  past: readonly Past[];
}

/** The pull request's title and body, made only from evidence. */
export function pullRequestText({ desk, original, judged, past }: ReportOptions): { title: string; body: string } {
  const kept = past.at(-1)?.review?.findings ?? [];
  const hurt = original.reasons.slice(0, MAX_REASONS).map((reason) => clip(reason, 400));
  const body = `The migration \`${migrationFile(desk)}\` hurt the running app when it was rehearsed on a copy with ${original.rows} rows. This rewrite was rehearsed on the same copy and judged safe.

## What hurt

${bullets(hurt)}

## Before and after

| | Original | Rewrite |
| --- | --- | --- |
| Verdict | ${original.verdict} | ${judged.verdict} |
| Longest blocked write (median of the runs) | ${ms(original.blockedMs)} | ${ms(judged.blockedMs)} |
| Bound | ${ms(original.boundMs)} | ${ms(judged.boundMs)} |
| Reasons against it | ${original.reasons.length} | ${judged.reasons.length} |

## Rounds

${bullets(past.map(roundLine))}
${kept.length > 0 ? `\n## Open remarks from the review\n\n${bullets(kept.map(findingText))}\n` : ""}`;
  return { title: `Make ${desk.target.migration} safe for the running app`, body };
}
