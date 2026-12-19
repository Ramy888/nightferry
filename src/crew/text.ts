export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b);

export const clip = (text: string, length: number): string => (text.length > length ? `${text.slice(0, length)}…` : text);

export function tail(text: string, length: number): string {
  const trimmed = text.trim();
  return trimmed.length > length ? `…${trimmed.slice(-length)}` : trimmed;
}

export const bullets = (items: readonly string[]): string => (items.length === 0 ? "- none" : items.map((item) => `- ${item}`).join("\n"));

/** The first few of many reasons, short enough for one line of the log. */
export function brief(reasons: readonly string[], shown = 3): string {
  const rest = reasons.length - shown;
  const more = rest > 0 ? `; and ${rest} more` : "";
  return reasons.slice(0, shown).map((reason) => clip(reason, 240)).join("; ") + more;
}
