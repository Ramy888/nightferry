import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type NightLog = (role: string, message: string) => void;

export interface NightLogOptions {
  now?: () => Date;
  echo?: (line: string) => void;
}

export function openNightLog(path: string, options: NightLogOptions = {}): NightLog {
  const now = options.now ?? (() => new Date());
  mkdirSync(dirname(path), { recursive: true });
  return (role, message) => {
    const stamp = now().toISOString().slice(0, 19) + "Z";
    const line = `${stamp}  ${role.padEnd(11)} ${message.replace(/\r?\n|\r/g, " ")}`;
    appendFileSync(path, line + "\n");
    options.echo?.(line);
  };
}
