/**
 * Draws a unified diff as coloured rows: removed lines red, added lines green,
 * and a line that was edited as one row with only its changed words marked.
 * Used for ```diff fences in Markdown and for the diff answer block.
 *
 * Like lib/content-html, this builds an HTML string and escapes every dynamic
 * value before adding markup.
 */
import { diffWordsWithSpace } from 'diff';
import { escapeHtml } from './html';

export const DIFF_FENCE_LANGUAGES = ['diff', 'patch'];

type DiffRow = { kind: 'same' | 'add' | 'remove' | 'edit' | 'merged' | 'file' | 'hunk'; text: string; html?: string };

/** Past this a word-by-word pass costs more than it shows; the line keeps its colour only. */
const MAX_WORD_DIFF_CHARS = 4000;
/** Two lines with less in common than this are a replacement, not an edit. */
const MIN_SHARED_RATIO = 0.4;

function fileLabel(oldLine: string, newLine: string): string {
  const name = (line: string) => line.slice(4).split('\t')[0].trim().replace(/^[ab]\//, '');
  const from = name(oldLine);
  const to = name(newLine);
  return from === to || from === '/dev/null' ? to : to === '/dev/null' ? from : `${from} → ${to}`;
}

function hunkLabel(line: string): string {
  const match = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@\s*(.*)$/);
  if (!match) return line;
  return [`Line ${match[1]}`, match[2]].filter(Boolean).join(' · ');
}

function parseRows(source: string): DiffRow[] {
  const lines = source.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  const rows: DiffRow[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) {
      rows.push({ kind: 'file', text: fileLabel(line, lines[i + 1]) });
      i += 1;
    } else if (line.startsWith('@@')) rows.push({ kind: 'hunk', text: hunkLabel(line) });
    else if (/^(diff |index |\\ )/.test(line)) continue;
    else if (line.startsWith('+')) rows.push({ kind: 'add', text: line.slice(1) });
    else if (line.startsWith('-')) rows.push({ kind: 'remove', text: line.slice(1) });
    else rows.push({ kind: 'same', text: line.startsWith(' ') ? line.slice(1) : line });
  }
  return rows;
}

function solid(text: string): number {
  return text.replace(/\s/g, '').length;
}

type Span = { same: string } | { removed: string; added: string };

/**
 * The spans of an edited line: text both versions share, and what was swapped
 * for what. A short joiner between two swaps (the dashes of a date, a comma)
 * joins them, so "11-01" becomes "12-13" as one change and not two.
 */
function editedSpans(before: string, after: string): Span[] {
  const spans: Span[] = [];
  const parts = diffWordsWithSpace(before, after);
  parts.forEach((part, i) => {
    const last = spans[spans.length - 1];
    const open = last && 'removed' in last ? last : undefined;
    if (part.added || part.removed) {
      const span = open ?? { removed: '', added: '' };
      if (part.removed) span.removed += part.value;
      else span.added += part.value;
      if (!open) spans.push(span);
      return;
    }
    const next = parts[i + 1];
    if (open && next && (next.added || next.removed) && /^\S{1,2}$/.test(part.value)) {
      open.removed += part.value;
      open.added += part.value;
    } else spans.push({ same: part.value });
  });
  return spans;
}

/**
 * Fold one edited line's old and new row into a single row that reads as the
 * new text, with the old words struck through beside what replaced them.
 */
function mergeEditedLine(removed: DiffRow, added: DiffRow): void {
  if (removed.text.length > MAX_WORD_DIFF_CHARS || added.text.length > MAX_WORD_DIFF_CHARS) return;
  const spans = editedSpans(removed.text, added.text);
  const shared = spans.reduce((total, span) => ('same' in span ? total + solid(span.same) : total), 0);
  if (shared < MIN_SHARED_RATIO * Math.max(solid(removed.text), solid(added.text))) return;
  removed.kind = 'edit';
  removed.html = spans.map((span) => ('same' in span
    ? escapeHtml(span.same)
    : `${span.removed ? `<del>${escapeHtml(span.removed)}</del>` : ''}${span.added ? `<ins>${escapeHtml(span.added)}</ins>` : ''}`)).join('');
  added.kind = 'merged';
}

/** Within each run of removed lines followed by added lines, pair them up in order. */
function mergeEditedLines(rows: DiffRow[]): void {
  let i = 0;
  while (i < rows.length) {
    if (rows[i].kind !== 'remove') {
      i += 1;
      continue;
    }
    let addStart = i;
    while (rows[addStart]?.kind === 'remove') addStart += 1;
    let end = addStart;
    while (rows[end]?.kind === 'add') end += 1;
    const pairs = Math.min(addStart - i, end - addStart);
    for (let k = 0; k < pairs; k += 1) mergeEditedLine(rows[i + k], rows[addStart + k]);
    i = end;
  }
}

const SIGN = { same: ' ', add: '+', remove: '−', edit: '±' };

/**
 * The diff as markup, or null when the text has no added or removed line to
 * show (not a diff after all: the caller draws it as plain code).
 */
export function renderDiffHtml(source: string): string | null {
  const rows = parseRows(source);
  if (!rows.some((row) => row.kind === 'add' || row.kind === 'remove')) return null;
  mergeEditedLines(rows);
  const onlyHunkAtTop = rows.filter((row) => row.kind === 'hunk').length === 1 && rows.find((row) => row.kind === 'hunk')?.text === 'Line 1';
  const body = rows.map((row) => {
    if (row.kind === 'file') return `<div class="cd-file">${escapeHtml(row.text)}</div>`;
    if (row.kind === 'hunk') return onlyHunkAtTop ? '' : `<div class="cd-hunk">${escapeHtml(row.text)}</div>`;
    if (row.kind === 'merged') return '';
    return `<div class="cd-row is-${row.kind}"><span class="cd-sign">${SIGN[row.kind as keyof typeof SIGN]}</span><span class="cd-text">${row.html ?? escapeHtml(row.text)}</span></div>`;
  }).join('');
  return `<div class="content-diff" role="group" aria-label="Changes">${body}</div>`;
}
