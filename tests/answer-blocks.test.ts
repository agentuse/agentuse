import { describe, expect, it } from 'bun:test';
import {
  AnswerBlocksError,
  answerBlocksToMarkdown,
  parseAnswerBlocks,
  readAnswerBlocks,
  withAnswerBlocksMarkdown,
  withoutAnswerBlocksMarkdown,
  type AnswerBlock,
} from '../src/shared/answer-blocks';
import { composeFinalOutput, createReportOutcomeTool, readOutcomeCall, type RunOutcome } from '../src/tools/report-outcome';
import { createAwaitHumanTool, normalizeAwaitHumanInput } from '../src/tools/await-human';
import { buildAwaitHumanDetails, collectRunOutcomes } from '../src/worker/approval-logs';

const blocks: AnswerBlock[] = [
  { type: 'stats', items: [{ value: '4 of 4', label: 'accounts queued', tone: 'good' }] },
  { type: 'table', columns: ['Account', 'When'], rows: [['X | thread', 'Tue 9:00']] },
  { type: 'callout', tone: 'warn', title: 'X can post late' },
];

describe('answer blocks', () => {
  it('accepts every shape within its limits and coerces numeric strings', () => {
    const parsed = parseAnswerBlocks([
      { type: 'text', title: 'Note', body: 'Line one\n\nLine two' },
      { type: 'stats', items: [{ value: 12, label: 'posts' }] },
      { type: 'bars', items: [{ label: 'A', value: 3, highlight: true }] },
      { type: 'items', items: [{ title: 'One', recommended: true }] },
      { type: 'facts', items: [{ label: 'Where', value: '#team' }] },
      { type: 'timeline', items: [{ text: 'Queued', when: '9:00' }] },
      { type: 'callout', tone: 'info', title: 'FYI' },
      { type: 'links', items: [{ label: 'PR', url: 'https://example.com/pr/1' }] },
      { type: 'copy', items: [{ label: 'Email', value: 'test+copy@stepcase.net' }, { value: 'bf5c183a' }] },
      { type: 'table', columns: ['a', 'b'], rows: [['1', '']] },
      { type: 'diff', before: 'Open for 14 days.', after: 'Open for 30 days.' },
      { type: 'diff', after: 'All new.' },
    ]);
    expect(parsed).toHaveLength(12);
    expect(parsed?.[11]).toEqual({ type: 'diff', before: '', after: 'All new.' });
    expect(parsed?.[1]).toEqual({ type: 'stats', items: [{ value: '12', label: 'posts' }] });
  });

  it('rejects with a message naming the field and the limit, never trims', () => {
    expect(() => parseAnswerBlocks([{ type: 'stats', items: [{ value: 'x'.repeat(17), label: 'a' }] }]))
      .toThrow('blocks[0].items[0].value is 17 characters; the limit is 16.');
    expect(() => parseAnswerBlocks([{ type: 'table', columns: ['a', 'b'], rows: [['only one']] }]))
      .toThrow('blocks[0].rows[0] needs 2 to 2 items; it has 1');
    expect(() => parseAnswerBlocks([{ type: 'links', items: [{ label: 'x', url: 'javascript:alert(1)' }] }]))
      .toThrow('must start with http:// or https://');
    expect(() => parseAnswerBlocks([{ type: 'gallery', media: [0] }])).toThrow('blocks[0].type must be one of');
    expect(() => parseAnswerBlocks([{ type: 'diff', before: 'Same', after: 'Same' }]))
      .toThrow('blocks[0].before and blocks[0].after are the same');
    expect(() => parseAnswerBlocks([{ type: 'copy', items: [{ value: 'a', label: 'x'.repeat(25) }] }]))
      .toThrow('blocks[0].items[0].label is 25 characters; the limit is 24.');
  });

  it('names every problem at once, so one retry can fix them all', () => {
    const problem = (() => {
      try {
        parseAnswerBlocks([
          { type: 'facts', items: [{ label: 'x'.repeat(25), value: 'y'.repeat(141) }] },
          'not a block',
          { type: 'stats', items: [] },
        ]);
      } catch (error) {
        return error as AnswerBlocksError;
      }
      return undefined;
    })();
    expect(problem).toBeInstanceOf(AnswerBlocksError);
    expect(problem!.problems).toHaveLength(4);
    expect(problem!.message).toStartWith('4 problems, fix all of them in one go:');
    expect(problem!.problems[0]).toContain('blocks[0].items[0].label is 25 characters; the limit is 24.');
    expect(problem!.problems[1]).toBe('blocks[0].items[0].value is 141 characters; the limit is 140. Cut at least 1; aim for 119 or fewer.');
    expect(problem!.problems[2]).toContain('blocks[1]');
    expect(problem!.problems[3]).toContain('blocks[2].items needs');
  });

  it('reads stored junk as no blocks, and an empty list as none', () => {
    expect(readAnswerBlocks([{ type: 'nope' }])).toBeUndefined();
    expect(parseAnswerBlocks([])).toBeUndefined();
  });

  it('turns blocks into Markdown and strips that Markdown back off a composed body', () => {
    const markdown = answerBlocksToMarkdown(blocks);
    expect(markdown).toContain('- **4 of 4** accounts queued');
    expect(markdown).toContain('| X \\| thread | Tue 9:00 |');
    expect(markdown).toContain('> ⚠️ **X can post late**');
    expect(answerBlocksToMarkdown([{ type: 'copy', items: [{ label: 'Email', value: 'a@b.co' }, { value: 'x`y' }] }]))
      .toBe('- **Email:** `a@b.co`\n- x`y');
    expect(answerBlocksToMarkdown([{ type: 'diff', title: 'Reply', before: 'Hi Sam,\nOpen for 14 days.', after: 'Hi Sam,\nOpen for 30 days.', note: 'Policy changed.' }]))
      .toBe('**Reply**\n```diff\n@@ -1,2 +1,2 @@\n Hi Sam,\n-Open for 14 days.\n+Open for 30 days.\n```\nPolicy changed.');
    expect(answerBlocksToMarkdown([{ type: 'diff', before: '', after: 'Run:\n```\nls\n```' }])).toMatch(/^````diff\n[\s\S]*\n````$/);
    const composed = withAnswerBlocksMarkdown(blocks, 'Rebuilt the plan.');
    expect(composed).toBe(`${markdown}\n\nRebuilt the plan.`);
    expect(withoutAnswerBlocksMarkdown(blocks, composed)).toBe('Rebuilt the plan.');
    expect(withoutAnswerBlocksMarkdown(blocks, 'Something else')).toBe('Something else');
  });
});

describe('report_outcome blocks', () => {
  const execute = (outcome: RunOutcome, input: unknown) => (createReportOutcomeTool(outcome) as any).execute(input);

  it('keeps the blocks and gives every text surface their Markdown before the details', async () => {
    const outcome: RunOutcome = {};
    await execute(outcome, { status: 'complete', headline: 'Scheduled 4 posts', details: 'Rebuilt the plan.', blocks, artifacts: [] });
    expect(outcome.complete?.blocks).toEqual(blocks);
    expect(composeFinalOutput(outcome.complete, '')).toBe(
      `✅ Complete: Scheduled 4 posts\n\n${answerBlocksToMarkdown(blocks)}\n\nRebuilt the plan.`
    );
  });

  it('refuses bad blocks as a tool error the model can fix, and records nothing', async () => {
    const outcome: RunOutcome = {};
    await expect(execute(outcome, { status: 'complete', headline: 'Done', blocks: [{ type: 'facts', items: [] }], artifacts: [] }))
      .rejects.toThrow('blocks[0].items needs 1 to 8 items; it has 0');
    expect(outcome).toEqual({});
  });

  it('reads stored calls with blocks the same way', () => {
    const call = readOutcomeCall('report_outcome', { status: 'complete', headline: 'Done', blocks, artifacts: [] });
    expect(call?.blocks).toEqual(blocks);
    expect(call?.details).toBe(answerBlocksToMarkdown(blocks));
    expect(readOutcomeCall('report_outcome', { status: 'incomplete', headline: 'Stuck', blocks, blocker: { kind: 'other', subject: 'x' }, artifacts: [] })?.blocks)
      .toBeUndefined();
  });

  it('gives the session row the blocks and only the body that follows them', () => {
    const input = { status: 'complete', headline: 'Done', details: 'Rebuilt the plan.', blocks, artifacts: [] };
    const { outcomeByPartId } = collectRunOutcomes([
      { id: 'o', type: 'tool', tool: 'report_outcome', state: { status: 'completed', input } },
      { id: 't', type: 'text', text: `✅ Complete: Done\n\n${withAnswerBlocksMarkdown(blocks, 'Rebuilt the plan.')}` },
    ]);
    expect(outcomeByPartId.get('o')).toEqual({ kind: 'complete', headline: 'Done', body: 'Rebuilt the plan.', blocks });
  });
});

describe('await_human blocks', () => {
  const base = { prompt: 'Post this?', changes: [{ label: 'Post to #team', content: 'Hello' }] };

  it('accepts valid blocks and refuses invalid ones with the field path', () => {
    const schema = createAwaitHumanTool('session-1').inputSchema as any;
    expect(schema.safeParse({ ...base, blocks: [{ type: 'facts', items: [{ label: 'Where', value: '#team' }] }] }).success).toBe(true);
    const bad = schema.safeParse({ ...base, blocks: [{ type: 'facts', items: [{ label: 'x'.repeat(25), value: 'y' }] }] });
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad.error.issues)).toContain('blocks[0].items[0].label is 25 characters; the limit is 24.');
  });

  it('gives each problem its own issue, beside the ones from other fields', () => {
    const schema = createAwaitHumanTool('session-1').inputSchema as any;
    const bad = schema.safeParse({
      ...base,
      on_approve: 'x'.repeat(301),
      blocks: [{ type: 'facts', items: [{ label: 'x'.repeat(25), value: 'y'.repeat(141) }] }],
    });
    expect(bad.error.issues.map((issue: any) => issue.path[0])).toEqual(['on_approve', 'blocks', 'blocks']);
    expect(bad.error.issues[0].message).toContain('max 300 characters; this is 301, so cut at least 1');
  });

  it('treats an empty list as not supplied', () => {
    expect(normalizeAwaitHumanInput({ ...base, blocks: [] })).toEqual(base);
  });

  it('carries the blocks onto the gate card', () => {
    const details = buildAwaitHumanDetails({ status: 'pending', input: { ...base, blocks } });
    expect(details?.blocks).toEqual(blocks);
  });
});
