/**
 * At-a-glance blocks an agent composes for a person to skim: the run's report
 * and the "why" around an approval. The agent sends data, never markup; the
 * session page draws each block itself, and every text surface (terminal,
 * Slack, a parent agent, the gate judge) reads the same blocks as Markdown.
 *
 * This is the intelligent-ui kit (~/.agents/skills/intelligent-ui) without its
 * media and interactive blocks: a report has no attached images to point at,
 * and an approval already has its own options and decision buttons. The diff
 * block is added here: an agent sends the two texts and the page works out
 * what changed.
 *
 * Browser-safe: imported by the serve web bundle, so no Node APIs.
 */

import { structuredPatch } from 'diff';

export type BlockTone = 'good' | 'bad' | 'warn';
export type CalloutTone = BlockTone | 'info';

export type AnswerBlock =
  | { type: 'text'; title?: string; body: string }
  | { type: 'stats'; items: { value: string; label: string; was?: string; change?: string; tone?: BlockTone }[] }
  | { type: 'bars'; title?: string; items: { label: string; value: number; display?: string; highlight?: boolean }[] }
  | { type: 'items'; items: { title: string; text?: string; recommended?: boolean }[] }
  | { type: 'facts'; items: { label: string; value: string }[] }
  | { type: 'timeline'; title?: string; items: { text: string; when?: string }[] }
  | { type: 'callout'; tone: CalloutTone; title: string; text?: string }
  | { type: 'links'; items: { label: string; url: string; note?: string }[] }
  | { type: 'copy'; items: { value: string; label?: string }[] }
  | { type: 'table'; title?: string; columns: string[]; rows: string[][] }
  | { type: 'diff'; title?: string; before: string; after: string; note?: string };

export const ANSWER_BLOCK_TYPES = ['text', 'stats', 'bars', 'items', 'facts', 'timeline', 'callout', 'links', 'copy', 'table', 'diff'] as const;

const MAX_BLOCKS = 12;
const MAX_BLOCKS_BYTES = 24 * 1024;

/**
 * One line per block, naming the shape of content it fits. Goes verbatim into
 * the tool field descriptions: it is what makes a model pick the right block.
 */
export const ANSWER_BLOCKS_GUIDE =
  'Blocks the page draws for a person to skim, in reading order (max 12). Pick the shape that fits the content, never decoration; leave a block out when a sentence says it. ' +
  'text {title?, body ≤600}: a short paragraph (Markdown links and emphasis allowed). ' +
  'stats {items:[{value ≤16, label ≤60, was?, change? ≤12, tone?: good|bad|warn}] 1–4}: the numbers that matter or moved. ' +
  'bars {title?, items:[{label ≤24, value: number ≥0, display? ≤16, highlight?}] 1–10}: values to rank or compare. ' +
  'items {items:[{title ≤60, text? ≤140, recommended?}] 1–6}: a few results or concepts, one card each. ' +
  'facts {items:[{label ≤24, value ≤140}] 1–8}: label/value pairs (where, when, who, how many). ' +
  'timeline {title?, items:[{text ≤120, when? ≤24}] 1–8}: what happened or will happen, in order. ' +
  'callout {tone: info|good|warn|bad, title ≤80, text? ≤280}: the one thing that is blocked, risky or needs a person. ' +
  'links {items:[{label ≤40, url (http/https), note? ≤80}] 1–5}: things to open. ' +
  'copy {items:[{value ≤120, label? ≤24}] 1–6}: short values a person will paste somewhere else (an email address, an ID, a code), drawn as pills with a copy button. ' +
  'table {title?, columns:[≤24 chars] 2–8, rows:[[cell ≤120, one per column]] 1–30}: rows that share the same fields. ' +
  'diff {title?, before ≤4000, after ≤4000, note? ≤140}: text that changed (a revised draft, an edited section of a file), one block per passage. Send the old and the new text as they are, with enough around the change to place it; the page marks the changed words. Leave before empty for text that is all new.';

/** `problems` holds every fault found, so a retry can fix them together. */
export class AnswerBlocksError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.length === 1
      ? problems[0]
      : [`${problems.length} problems, fix all of them in one go:`, ...problems.map((problem) => `- ${problem}`)].join('\n'));
  }
}

function bad(message: string): never {
  throw new AnswerBlocksError([message]);
}

/** Run one check; on a fault note it and carry on, so the rest is checked too. */
function attempt<T>(problems: string[], check: () => T): T | undefined {
  try {
    return check();
  } catch (error) {
    if (!(error instanceof AnswerBlocksError)) throw error;
    problems.push(...error.problems);
    return undefined;
  }
}

/** A model cannot count characters, so the target sits below the limit. */
function tooLong(field: string, length: number, max: number): string {
  return `${field} is ${length} characters; the limit is ${max}. Cut at least ${length - max}; aim for ${Math.floor(max * 0.85)} or fewer.`;
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) bad(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function checkStr(value: unknown, field: string, max: number, opts: { optional?: boolean; multiline?: boolean } = {}): string | undefined {
  if (value === undefined || value === null || value === '') {
    if (opts.optional) return undefined;
    bad(`${field} is required`);
  }
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value !== 'string') bad(`${field} must be a string`);
  let clean = value.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim();
  if (!opts.multiline) clean = clean.replace(/\s*\n\s*/g, ' ');
  if (!clean) {
    if (opts.optional) return undefined;
    bad(`${field} is required`);
  }
  if ([...clean].length > max) bad(tooLong(field, [...clean].length, max));
  return clean;
}

function checkList(value: unknown, field: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value)) bad(`${field} must be a list`);
  if (value.length < min || value.length > max) bad(`${field} needs ${min} to ${max} items; it has ${value.length}`);
  return value;
}

function checkTone(value: unknown, field: string, allowInfo: boolean): CalloutTone | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const allowed = allowInfo ? ['good', 'bad', 'warn', 'info'] : ['good', 'bad', 'warn'];
  if (typeof value !== 'string' || !allowed.includes(value)) bad(`${field} must be one of ${allowed.join(', ')}`);
  return value as CalloutTone;
}

function opt<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

/** Faults go to `problems`; the block returned beside a fault is incomplete and must not be used. */
function parseBlock(raw: unknown, i: number, problems: string[]): AnswerBlock {
  const str = (...args: Parameters<typeof checkStr>) => attempt(problems, () => checkStr(...args));
  const tone = (...args: Parameters<typeof checkTone>) => attempt(problems, () => checkTone(...args));
  const list = (...args: Parameters<typeof checkList>) =>
    attempt(problems, () => checkList(...args)) ?? (Array.isArray(args[0]) ? args[0] : []);
  const f = `blocks[${i}]`;
  const b = record(raw, f);
  const item = (r: unknown, j: number) => record(r, `${f}.items[${j}]`);
  switch (b.type) {
    case 'text':
      return { type: 'text', ...opt('title', str(b.title, `${f}.title`, 80, { optional: true })), body: str(b.body, `${f}.body`, 600, { multiline: true })! };
    case 'stats':
      return {
        type: 'stats',
        items: list(b.items, `${f}.items`, 1, 4).map((r, j) => {
          const s = item(r, j);
          const g = `${f}.items[${j}]`;
          return {
            value: str(s.value, `${g}.value`, 16)!,
            label: str(s.label, `${g}.label`, 60)!,
            ...opt('was', str(s.was, `${g}.was`, 16, { optional: true })),
            ...opt('change', str(s.change, `${g}.change`, 12, { optional: true })),
            ...opt('tone', tone(s.tone, `${g}.tone`, false) as BlockTone | undefined),
          };
        }),
      };
    case 'bars':
      return {
        type: 'bars',
        ...opt('title', str(b.title, `${f}.title`, 80, { optional: true })),
        items: list(b.items, `${f}.items`, 1, 10).map((r, j) => {
          const s = item(r, j);
          const g = `${f}.items[${j}]`;
          if (typeof s.value !== 'number' || !Number.isFinite(s.value) || s.value < 0) bad(`${g}.value must be a number of 0 or more; put the text to show in display`);
          return {
            label: str(s.label, `${g}.label`, 24)!,
            value: s.value,
            ...opt('display', str(s.display, `${g}.display`, 16, { optional: true })),
            ...(s.highlight === true ? { highlight: true } : {}),
          };
        }),
      };
    case 'items':
      return {
        type: 'items',
        items: list(b.items, `${f}.items`, 1, 6).map((r, j) => {
          const s = item(r, j);
          const g = `${f}.items[${j}]`;
          return {
            title: str(s.title, `${g}.title`, 60)!,
            ...opt('text', str(s.text, `${g}.text`, 140, { optional: true })),
            ...(s.recommended === true ? { recommended: true } : {}),
          };
        }),
      };
    case 'facts':
      return {
        type: 'facts',
        items: list(b.items, `${f}.items`, 1, 8).map((r, j) => {
          const s = item(r, j);
          return { label: str(s.label, `${f}.items[${j}].label`, 24)!, value: str(s.value, `${f}.items[${j}].value`, 140)! };
        }),
      };
    case 'timeline':
      return {
        type: 'timeline',
        ...opt('title', str(b.title, `${f}.title`, 80, { optional: true })),
        items: list(b.items, `${f}.items`, 1, 8).map((r, j) => {
          const s = item(r, j);
          return { text: str(s.text, `${f}.items[${j}].text`, 120)!, ...opt('when', str(s.when, `${f}.items[${j}].when`, 24, { optional: true })) };
        }),
      };
    case 'callout':
      return {
        type: 'callout',
        tone: tone(b.tone, `${f}.tone`, true) ?? 'info',
        title: str(b.title, `${f}.title`, 80)!,
        ...opt('text', str(b.text, `${f}.text`, 280, { optional: true })),
      };
    case 'links':
      return {
        type: 'links',
        items: list(b.items, `${f}.items`, 1, 5).map((r, j) => {
          const s = item(r, j);
          const g = `${f}.items[${j}]`;
          const url = str(s.url, `${g}.url`, 2000)!;
          if (!/^https?:\/\//i.test(url)) bad(`${g}.url must start with http:// or https://`);
          return { label: str(s.label, `${g}.label`, 40)!, url, ...opt('note', str(s.note, `${g}.note`, 80, { optional: true })) };
        }),
      };
    case 'copy':
      return {
        type: 'copy',
        items: list(b.items, `${f}.items`, 1, 6).map((r, j) => {
          const s = item(r, j);
          const g = `${f}.items[${j}]`;
          return { value: str(s.value, `${g}.value`, 120)!, ...opt('label', str(s.label, `${g}.label`, 24, { optional: true })) };
        }),
      };
    case 'table': {
      const columns = list(b.columns, `${f}.columns`, 2, 8).map((c, j) => str(c, `${f}.columns[${j}]`, 24)!);
      const rows = list(b.rows, `${f}.rows`, 1, 30).map((r, j) => {
        const cells = list(r, `${f}.rows[${j}]`, columns.length, columns.length);
        return cells.map((c, k) => str(c, `${f}.rows[${j}][${k}]`, 120, { optional: true }) ?? '');
      });
      return { type: 'table', ...opt('title', str(b.title, `${f}.title`, 80, { optional: true })), columns, rows };
    }
    case 'diff': {
      const before = str(b.before, `${f}.before`, 4000, { optional: true, multiline: true }) ?? '';
      const after = str(b.after, `${f}.after`, 4000, { optional: true, multiline: true }) ?? '';
      if (before === after) bad(`${f}.before and ${f}.after are the same; a diff block shows text that changed`);
      return {
        type: 'diff',
        ...opt('title', str(b.title, `${f}.title`, 80, { optional: true })),
        before,
        after,
        ...opt('note', str(b.note, `${f}.note`, 140, { optional: true })),
      };
    }
    default:
      bad(`${f}.type must be one of ${ANSWER_BLOCK_TYPES.join(', ')}`);
  }
}

/**
 * Check blocks a model sent. Throws AnswerBlocksError with a message the model
 * can act on (which field, what was wrong, the limit), naming every fault at
 * once: reported one at a time, each fix used up a whole retry. Rejects, never trims.
 * An absent or empty list is undefined: blocks are always optional.
 */
export function parseAnswerBlocks(raw: unknown): AnswerBlock[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const problems: string[] = [];
  const blocks = checkList(raw, 'blocks', 0, MAX_BLOCKS)
    .map((b, i) => attempt(problems, () => parseBlock(b, i, problems)))
    .filter((block): block is AnswerBlock => block !== undefined);
  if (problems.length > 0) throw new AnswerBlocksError(problems);
  if (blocks.length === 0) return undefined;
  const bytes = new TextEncoder().encode(JSON.stringify(blocks)).length;
  if (bytes > MAX_BLOCKS_BYTES) bad(`blocks add up to ${bytes} bytes; the limit is ${MAX_BLOCKS_BYTES}. Keep what the person needs to skim and put the rest in the Markdown body or a saved artifact.`);
  return blocks;
}

/** Stored blocks, read back. Invalid data (an older or hand-edited record) reads as none. */
export function readAnswerBlocks(raw: unknown): AnswerBlock[] | undefined {
  try {
    return parseAnswerBlocks(raw);
  } catch {
    return undefined;
  }
}

const CALLOUT_MARK: Record<CalloutTone, string> = { info: 'ℹ️', good: '✅', warn: '⚠️', bad: '❌' };

function code(text: string): string {
  return text.includes('`') ? text : `\`${text}\``;
}

function cell(text: string): string {
  return text.replace(/\|/g, '\\|');
}

/**
 * A diff block as unified-diff lines: what every text surface shows in a
 * ```diff fence, and what the page colours.
 */
export function diffBlockPatch(block: { before: string; after: string }): string {
  const lines = (text: string) => (text ? `${text}\n` : '');
  const patch = structuredPatch('', '', lines(block.before), lines(block.after), '', '', { context: 3 });
  return patch.hunks
    .flatMap((hunk) => [`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines.filter((line) => !line.startsWith('\\'))])
    .join('\n');
}

function fenced(language: string, body: string): string {
  const fence = '`'.repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map((run) => run[0].length + 1)));
  return `${fence}${language}\n${body}\n${fence}`;
}

function blockMarkdown(b: AnswerBlock): string {
  const heading = (title: string | undefined) => (title ? `**${title}**\n` : '');
  switch (b.type) {
    case 'text':
      return `${heading(b.title)}${b.body}`;
    case 'stats':
      return b.items.map((s) => {
        const moved = [s.was && `was ${s.was}`, s.change].filter(Boolean).join(', ');
        return `- **${s.value}** ${s.label}${moved ? ` (${moved})` : ''}`;
      }).join('\n');
    case 'bars':
      return heading(b.title) + b.items.map((it) => `- ${it.highlight ? `**${it.label}**` : it.label}: ${it.display ?? it.value.toLocaleString('en-US')}`).join('\n');
    case 'items':
      return b.items.map((it) => `- **${it.title}**${it.recommended ? ' (recommended)' : ''}${it.text ? `: ${it.text}` : ''}`).join('\n');
    case 'facts':
      return b.items.map((it) => `- **${it.label}:** ${it.value}`).join('\n');
    case 'timeline':
      return heading(b.title) + b.items.map((it, i) => `${i + 1}. ${it.when ? `${it.when}: ` : ''}${it.text}`).join('\n');
    case 'callout':
      return `> ${CALLOUT_MARK[b.tone]} **${b.title}**${b.text ? ` ${b.text}` : ''}`;
    case 'links':
      return b.items.map((it) => `- [${it.label}](${it.url})${it.note ? `: ${it.note}` : ''}`).join('\n');
    case 'copy':
      return b.items.map((it) => `- ${it.label ? `**${it.label}:** ` : ''}${code(it.value)}`).join('\n');
    case 'table':
      return heading(b.title) + [
        `| ${b.columns.map(cell).join(' | ')} |`,
        `|${b.columns.map(() => '---').join('|')}|`,
        ...b.rows.map((row) => `| ${row.map(cell).join(' | ')} |`),
      ].join('\n');
    case 'diff':
      return `${heading(b.title)}${fenced('diff', diffBlockPatch(b))}${b.note ? `\n${b.note}` : ''}`;
  }
}

/** The same blocks as Markdown, for every surface that shows text. */
export function answerBlocksToMarkdown(blocks: AnswerBlock[] | undefined): string {
  return (blocks ?? []).map(blockMarkdown).join('\n\n');
}

/** Blocks first, then the Markdown body: the text form of a report that has both. */
export function withAnswerBlocksMarkdown(blocks: AnswerBlock[] | undefined, body: string | undefined): string {
  return [answerBlocksToMarkdown(blocks), body?.trim() ?? ''].filter(Boolean).join('\n\n');
}

/**
 * The inverse, for the page that draws the blocks itself: drop their Markdown
 * from the front of a body that a text surface composed, so the page does not
 * show the same content twice.
 */
export function withoutAnswerBlocksMarkdown(blocks: AnswerBlock[] | undefined, body: string): string {
  const markdown = answerBlocksToMarkdown(blocks);
  if (!markdown) return body;
  const trimmed = body.trim();
  return trimmed.startsWith(markdown) ? trimmed.slice(markdown.length).trim() : body;
}
