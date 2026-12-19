import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export type NightLog = (role: string, message: string) => void;

export interface NightLogOptions {
  now?: () => Date;
  echo?: (line: string) => void;
}

export interface LogLine {
  /** Milliseconds since 1970. */
  at: number;
  role: string;
  message: string;
}

const STAMP_LENGTH = 20;
const ROLE_LENGTH = 11;
const ROLE_START = STAMP_LENGTH + 2;

/** Reads back what `openNightLog` wrote. A line that a kill cut short is left out. */
export function readNightLog(text: string): LogLine[] {
  return text.split("\n").flatMap((line) => {
    const at = Date.parse(line.slice(0, STAMP_LENGTH));
    const role = line.slice(ROLE_START, ROLE_START + ROLE_LENGTH).trim();
    const message = line.slice(ROLE_START + ROLE_LENGTH + 1);
    return Number.isNaN(at) || role === "" ? [] : [{ at, role, message }];
  });
}

export function openNightLog(path: string, options: NightLogOptions = {}): NightLog {
  const now = options.now ?? (() => new Date());
  mkdirSync(dirname(path), { recursive: true });
  // A kill can cut the last line short, and the next one must not be glued to it.
  if (existsSync(path) && !/(?:^|\n)$/.test(readFileSync(path, "utf8"))) appendFileSync(path, "\n");
  return (role, message) => {
    const stamp = now().toISOString().slice(0, 19) + "Z";
    const line = `${stamp}  ${role.padEnd(ROLE_LENGTH)} ${message.replace(/\r?\n|\r/g, " ")}`;
    appendFileSync(path, line + "\n");
    options.echo?.(line);
  };
}
