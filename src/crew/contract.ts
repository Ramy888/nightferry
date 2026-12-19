import type { CrewOptions, Desk } from "./desk.ts";
import type { Round } from "./evidence.ts";
import { fileAt } from "./repo.ts";
import { tail } from "./text.ts";

const DROP = /\bdrop\s(?:table|column|constraint|index|trigger|function|type|schema|view|sequence|default|not null)\b|\.drop\w*\(/i;
const COMMENT = /^\s*(?:\/\/|\/?\*|--)/;
const MAX_LENGTH = 240;

/** The statements of a migration that drop something, each on one line. */
export function dropsIn(source: string): string[] {
  const code = source.split("\n").filter((line) => !COMMENT.test(line)).join(" ");
  const statements = code.split(/[;`]/).map((statement) => statement.split(/\s+/).filter(Boolean).join(" "));
  return statements.filter((statement) => DROP.test(statement)).map((statement) => tail(statement, MAX_LENGTH));
}

export async function contractsIn(crew: CrewOptions, desk: Desk, sha: string, files: readonly string[]): Promise<NonNullable<Round["contracts"]>> {
  const found: NonNullable<Round["contracts"]> = [];
  for (const file of files) {
    if (!file.startsWith(`target/${desk.target.name}/contract/`) || !file.endsWith(".ts")) continue;
    const source = await fileAt({ ...crew.git, repo: crew.repo, sha, file });
    if (source !== undefined) found.push({ file, drops: dropsIn(source) });
  }
  return found;
}
