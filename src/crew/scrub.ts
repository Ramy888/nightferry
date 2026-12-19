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
const SCHEME_CHARACTER = /[a-z0-9+.-]/i;
const LOGIN_END = /[\s/@]/;
const URL_END = /[\s"'`)]/;
const ABSOLUTE_PATH =
  /(?<![\w.~>-])\/(?:Users|home|private|var|tmp|opt|usr|root|etc|mnt|srv|Volumes|Library|Applications|System|workspace)\/[^\s"'`),:;]*/g;

function indexOfEnd(text: string, from: number, end: RegExp): number {
  let at = from;
  while (at < text.length && !end.test(text.charAt(at))) at += 1;
  return at;
}

/** Looks both ways from each `://`, because one regular expression for the whole URL takes quadratic time on long words. */
function replaceUrlsWithLogin(text: string, shown: string): string {
  let result = "";
  let done = 0;
  let colon = text.indexOf("://");
  while (colon !== -1) {
    let start = colon;
    while (start > done && SCHEME_CHARACTER.test(text.charAt(start - 1))) start -= 1;
    const login = colon + "://".length;
    const at = indexOfEnd(text, login, LOGIN_END);
    const host = at + 1;
    const end = text[at] === "@" ? indexOfEnd(text, host, URL_END) : host;
    let next = login;
    if (start < colon && at > login && end > host) {
      result += text.slice(done, start) + shown;
      done = end;
      next = end;
    }
    colon = text.indexOf("://", next);
  }
  return result + text.slice(done);
}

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
  const text = (given: string): string => {
    const withoutKnown = known.reduce((result, [secret, shown]) => result.replaceAll(secret, shown), given);
    return replaceUrlsWithLogin(withoutKnown, "<url>").replace(ABSOLUTE_PATH, "<path>");
  };
  const any = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(any);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, any(item)]));
  };
  return <T>(value: T): T => any(value) as T;
}
