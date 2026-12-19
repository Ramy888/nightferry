import { existsSync } from "node:fs";
import { join } from "node:path";
import { sentBackFor } from "./desk.ts";
import type { Desk, Past } from "./desk.ts";
import type { Judged, Plan } from "./evidence.ts";
import { COMMANDS, editableFolders, lockedFiles } from "./scope.ts";
import { bullets, clip } from "./text.ts";

const MAX_REASONS = 40;
const MAX_REASON = 4000;
const MAX_DIFF = 200_000;

const listed = (reasons: readonly string[]): string => {
  const rest = reasons.length - MAX_REASONS;
  const shown = reasons.slice(0, MAX_REASONS).map((reason) => clip(reason, MAX_REASON));
  return bullets(rest > 0 ? [...shown, `and ${rest} more`] : shown);
};

function pastRounds(past: readonly Past[]): string {
  const told = past.flatMap((entry) => {
    const back = sentBackFor(entry);
    return back ? [`Round ${entry.round} was sent back by ${back.by}:\n${listed(back.reasons)}`] : [];
  });
  return told.length === 0 ? "This is the first round." : told.join("\n\n");
}

export const migrationFile = ({ target }: Desk): string => `${target.migrations}/${target.migration}.ts`;

const homeOf = ({ target }: Desk): string => `target/${target.name}`;

/** Undefined when the target has app code. */
function noAppCode(desk: Desk): string | undefined {
  const home = homeOf(desk);
  if (existsSync(join(desk.worktree, home, "src"))) return undefined;
  return `This target has no app code. The running release and the next one are the statements in ${home}/writers.ts. Add nothing that imitates an app.`;
}

function noAppCodeParagraph(desk: Desk): string {
  const fact = noAppCode(desk);
  return fact === undefined ? "" : `\n${fact}\n`;
}

export interface TirionBrief {
  desk: Desk;
  original: Judged;
  instructions: string;
  past: readonly Past[];
}

export function tirionBrief({ desk, original, instructions, past }: TirionBrief): string {
  const { target, worktree } = desk;
  const home = homeOf(desk);
  return `# Goal

Rewrite the database migration ${migrationFile(desk)} so that it can run while the app is serving traffic. It must deliver the same schema and data as it does now, without blocking the app's writes and without breaking the release that is running or the next one. Both releases run at the same time for a while.

# What was measured when the original migration ran under load

${listed(original.reasons)}

# Approach

${instructions}

# Earlier rounds

${pastRounds(past)}

# Rules for the migration

- Edit the migration in place, or split it into more files in ${target.migrations}/ with later timestamps.
- A migration that was interrupted at any point must be safe to run again.
- Build indexes CONCURRENTLY with \`ensureIndex\` from src/backfill/index-state.ts, in a migration that exports \`config = { transaction: false }\`.
- Add foreign keys and checks as NOT VALID first, then VALIDATE them in a separate statement.
- Change existing rows in batches with \`runBackfill\` from src/backfill/backfill.ts.
- Set \`lock_timeout\` for every statement that takes a strong lock.
- Never rename or DROP a table or a column. While both releases run, keep the old and the new shape in step with a trigger. Put the destructive step in ${home}/contract/<timestamp>_<name>.ts, which a person signs and runs later; nothing runs it now.

# Rules for the rest

- ${noAppCode(desk) ?? `Move the app code in ${home}/src to the new shape.`}
- Update the target's tests in test/target/ and test the new behaviour. Never weaken or delete a test to make it pass.
- Say in ${home}/README.md what changed.
- Do not commit; that is done for you.

# Code quality

SonarQube judges the change, and it must find no bugs, vulnerabilities, code smells or security hotspots:

- Node runs the TypeScript directly: no enums, namespaces or parameter properties, ESM only, and local imports end in \`.ts\`.
- Small plain functions and few dependencies. Comment only a reason that is not obvious.
- New code has at least 80% test coverage, with tests that check behaviour, and under 3% duplicated lines.
- \`.sort()\` always gets a comparator (S2871); compare strings by code unit, not by locale.
- No regular expression with two adjacent quantifiers that can match the same text (S8786).
- Never silence a rule with NOSONAR, an exclusion or a disable comment.

# What you may touch

You may change files in ${editableFolders(target).join(" and ")}, except:
${bullets(lockedFiles(target, worktree))}

You may run these commands, and no others:
${bullets(COMMANDS)}

Both must pass before you finish.
`;
}

export interface ScoutInput {
  desk: Desk;
  source: string;
  sizes: Record<string, number>;
}

export function scoutInput({ desk, source, sizes }: ScoutInput): string {
  const { oldWriters } = desk.target;
  return `The migration ${migrationFile(desk)}:

${source}

The statements the running app sends all the time, each with its writer's name:

${bullets(oldWriters.map(({ name, sql }) => `${name}: ${sql}`))}

The tables and their rows:

${bullets(Object.entries(sizes).map(([table, rows]) => `${table}: ${rows}`))}
`;
}

export interface RewriterInput {
  desk: Desk;
  plan: Plan;
  original: Judged;
  source: string;
  past: readonly Past[];
}

export function rewriterInput({ desk, plan, original, source, past }: RewriterInput): string {
  const risks = plan.risks.map(({ statement, lock, blocks, why }) => `"${statement}" takes ${lock}, blocks ${blocks}: ${why}`);
  const broken = plan.breaksRunningApp.map(({ writer, reason }) => `${writer}: ${reason}`);
  return `The migration ${migrationFile(desk)}${past.length > 0 ? ", as it was before the first round" : ""}:

${source}
${noAppCodeParagraph(desk)}
The Scout's plan. Risks:
${bullets(risks)}
What it breaks in the running app:
${bullets(broken)}
Approach: ${plan.approach}

What was measured when the original ran under load:
${listed(original.reasons)}

${pastRounds(past)}
`;
}

export interface SkepticInput {
  desk: Desk;
  diff: string;
  original: Judged;
  judged: Judged;
}

export function skepticInput({ desk, diff, original, judged }: SkepticInput): string {
  const cut = diff.length > MAX_DIFF ? `\n[the diff is longer; only its first ${MAX_DIFF} characters are shown]` : "";
  return `The rewrite of ${migrationFile(desk)}, as a diff against the code before it:

${diff.slice(0, MAX_DIFF)}${cut}
${noAppCodeParagraph(desk)}
Why the original was rewritten:
${listed(original.reasons)}

The judge measured the rewrite: verdict ${judged.verdict}, longest blocked write ${Math.round(judged.blockedMs)} ms with a bound of ${Math.round(judged.boundMs)} ms.
`;
}
