const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?'")\]}]+$/;

function trimUrl(url: string): string {
  const trimmed = url.replace(TRAILING_PUNCTUATION, "");
  const opened = (trimmed.match(/\(/g) ?? []).length;
  const closed = (trimmed.match(/\)/g) ?? []).length;
  return opened > closed && url.slice(trimmed.length).startsWith(")") ? `${trimmed})` : trimmed;
}

/**
 * The web address under a click. `line` is the whole line, which may wrap over
 * several rows; `row` is the text of the row clicked and `col` the column in it.
 */
export function urlAtClick(line: string, row: string, col: number): string | undefined {
  const rowStart = Math.max(0, line.indexOf(row.trimEnd()));
  const offset = rowStart + col;
  for (const match of line.matchAll(URL_PATTERN)) {
    const url = trimUrl(match[0]);
    if (offset >= match.index && offset < match.index + url.length) return url;
  }
  return undefined;
}
