import { describe, expect, it } from 'bun:test';
import { createAwaitHumanTool, normalizeAwaitHumanInput } from '../src/tools/await-human';
import { gateOutcomesMarkdown, readGateOutcomes } from '../src/shared/gate-outcomes';
import { buildAwaitHumanDetails } from '../src/worker/approval-logs';
import { renderGatePayload } from '../src/verify/gate';
import { collectGateArtifactPaths } from '../src/session/gate-artifacts';

const gate = {
  prompt: 'Is the blog post "How to Nap" ready?',
  on_approve: 'It goes to page layout. Nothing is public yet.',
  on_reject: 'The article is dropped.',
  check_first: 'The 20-minute advice.',
  artifact_path: 'content/drafts/nap/index.md',
  artifact_title: 'Read the full article',
};

describe('what an approval says each answer does', () => {
  it('reaches the card', () => {
    expect(buildAwaitHumanDetails({ status: 'pending', input: gate })).toMatchObject({
      onApprove: gate.on_approve,
      onReject: gate.on_reject,
      checkFirst: gate.check_first,
      artifactTitle: gate.artifact_title,
    });
  });

  it('is shown to the judge, so the reviewer never reads a line it did not see', async () => {
    const payload = await renderGatePayload(gate);
    for (const text of [gate.on_approve, gate.on_reject, gate.check_first]) expect(payload).toContain(text);
  });

  it('leaves a gate without it exactly as before', async () => {
    expect(readGateOutcomes({ prompt: 'Ship?' })).toEqual({});
    expect(gateOutcomesMarkdown({})).toBe('');
    expect(await renderGatePayload({ prompt: 'Ship?' })).toBe('## Approval request\nShip?');
  });

  it('treats blank values as not supplied', () => {
    expect(normalizeAwaitHumanInput({ prompt: 'Ship?', on_approve: '', on_reject: '', check_first: '', artifact_title: '' }))
      .toEqual({ prompt: 'Ship?' });
  });

  it('never makes a file that a yes will create a reason to refuse the gate', () => {
    expect(collectGateArtifactPaths({ prompt: 'Ship?', on_approve: 'Saves out/hero.png.', risk: 'See shots/now.png' }))
      .toEqual(['shots/now.png', 'out/hero.png']);
  });

  it('tells the agent how long an over-long answer was', () => {
    const schema = createAwaitHumanTool('session-1').inputSchema as any;
    const result = schema.safeParse({ ...gate, check_first: 'x'.repeat(340) });
    expect(result.error.issues[0].message).toContain('this is 340, so cut at least 40');
  });
});
