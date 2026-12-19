/** GitHub turns these into a mention, an issue link, a link or a formula, also after a backslash, but never inside code. */
const COMES_ALIVE = /@|#\d|\bGH-\d|:\/\/|\bwww\.|\$/i;
const MARKUP = /[\\`*_[\]<>&|~]/g;
const STARTS_A_BLOCK = /^[-+#]/;
const LIST_NUMBER = /^\d+[.)]$/;
const PLAIN_LINK = /^https:\/\/[\w.-]+\/[\w./-]+$/;

/** One line without control characters, or the invisible ones that reorder or split text. */
const words = (text: string): string[] =>
  text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/\p{Cf}/gu, "").split(/\s+/).filter(Boolean);

/** Text as code on one line. A backtick or a pipe would end the code or a table's cell, so neither stays as it is. */
export const code = (text: string): string => `\`${words(text).join(" ").replaceAll("`", "'").replaceAll("|", "¦")}\``;

function atStart(word: string): string {
  if (STARTS_A_BLOCK.test(word)) return `\\${word}`;
  return LIST_NUMBER.test(word) ? `${word.slice(0, -1)}\\${word.slice(-1)}` : word;
}

/** Text that was not written here, as one line that GitHub shows as it is. */
export const inline = (text: string): string =>
  words(text)
    .map((word, index) => {
      if (COMES_ALIVE.test(word)) return code(word);
      const escaped = word.replace(MARKUP, String.raw`\$&`);
      return index === 0 ? atStart(escaped) : escaped;
    })
    .join(" ");

/** A link when the address is a plain https one, otherwise only its text, which must be written here. */
export const link = (text: string, url: string | undefined): string => (url !== undefined && PLAIN_LINK.test(url) ? `[${text}](${url})` : text);
