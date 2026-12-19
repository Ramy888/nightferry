import { hostname as osHostname } from "node:os";
import { isSecretName } from "./child-env.ts";

export type Scrub = <T>(value: T) => T;

export interface ScrubOptions {
  /** What to write instead of a known folder, e.g. `<repo>`, and that folder. */
  roots: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  hostname?: string;
}

const MIN_LENGTH = 4;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const URL_WITH_LOGIN = /[a-z]+:\/\/[^\s/@]+@[^\s"'`)]+/gi;
const ABSOLUTE_PATH =
  /(?<![\w.~>-])\/(?:Users|home|private|var|tmp|opt|usr|root|etc|mnt|srv|Volumes|Library|Applications|System|workspace)\/[^\s"'`),:;]*/g;

function parsedUrl(text: string): URL | undefined {
  return URL.canParse(text) ? new URL(text) : undefined;
}

/** Each text that must not be published, with what is written instead, in the order they are replaced. */
function replacements({ roots, env = process.env, hostname = osHostname() }: ScrubOptions): [secret: string, shown: string][] {
  const whole: [string, string][] = [];
  const parts: [string, string][] = [];
  for (const [name, value = ""] of Object.entries(env)) {
    const url = name.endsWith("_URL") ? parsedUrl(value) : undefined;
    if (isSecretName(name) || url?.password || name.endsWith("DATABASE_URL")) whole.push([value, `<${name}>`]);
    if (url && name.endsWith("DATABASE_URL") && !LOOPBACK.has(url.hostname)) parts.push([url.hostname, "<host>"]);
    if (url?.password) parts.push([decodeURIComponent(url.password), "<password>"], [url.password, "<password>"]);
  }
  const folders = Object.entries(roots).map(([shown, folder]): [string, string] => [folder, shown]);
  const names: [string, string][] = LOOPBACK.has(hostname) ? [] : [[hostname, "<host>"], [hostname.split(".")[0] ?? "", "<host>"]];
  const longestFirst = (list: [string, string][]) => list.filter(([text]) => text.length >= MIN_LENGTH).sort(([a], [b]) => b.length - a.length);
  return [...longestFirst(whole), ...longestFirst(folders), ...longestFirst([...parts, ...names])];
}

/** Makes text, and every text inside a value, fit to be published: no absolute paths, host names, tokens or logins. */
export function createScrub(options: ScrubOptions): Scrub {
  const known = replacements(options);
  const text = (given: string): string =>
    known
      .reduce((result, [secret, shown]) => result.replaceAll(secret, shown), given)
      .replace(URL_WITH_LOGIN, "<url>")
      .replace(ABSOLUTE_PATH, "<path>");
  const any = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(any);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, any(item)]));
  };
  return <T>(value: T): T => any(value) as T;
}
