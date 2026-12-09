import { describe, expect, it } from 'bun:test';
import { chatFollowUpPrompt, chatSenderName, isChatGateMessage } from '../src/session/chat-message';
import { gatherApprovalContext, gatherHumanApprovalHistory } from '../src/runner/session-helper';
import { shouldDeferGateReviewToHuman } from '../src/verify/gate';
import type { SessionManager } from '../src/session';

// A coding agent (Claude Code, Codex) can message a run through the MCP tools.
// Its words must never count as the reviewer's: not as a learning, and not as
// the human comment that lets the next gate skip the judge.
const gate = (output: Record<string, unknown>) => ({
  type: 'tool', tool: 'await_human', callID: 'c', id: 'p',
  state: { status: 'completed', input: { prompt: 'Post this?', draft: 'Draft text' }, output },
});

function sessionWith(outputs: Record<string, unknown>[]): SessionManager {
  return {
    getSessionMessages: async () => [{ id: 'm1' }],
    getMessageParts: async () => outputs.map(gate),
  } as unknown as SessionManager;
}

const chatComment = { status: 'comment', comment: 'Make it shorter', reviewer: { username: 'Claude Code' }, source: 'chat' };
const humanComment = { status: 'comment', comment: 'Lead with the number', reviewer: { username: 'web' } };

describe('a coding agent message to a run', () => {
  it('is told apart from a person by its source', () => {
    expect(isChatGateMessage(chatComment)).toBe(true);
    expect(isChatGateMessage(humanComment)).toBe(false);
    expect(isChatGateMessage(undefined)).toBe(false);
  });

  it('is never captured as a learning from the reviewer', async () => {
    const context = await gatherApprovalContext(sessionWith([chatComment, humanComment]), 's1', 'a1');
    expect(context.reviews.map((review) => review.comment)).toEqual(['Lead with the number']);
    expect(context.humanGates).toBe(1);
  });

  it('shows in the judge history as a coding agent message', async () => {
    const history = await gatherHumanApprovalHistory(sessionWith([humanComment, chatComment]), 's1', 'a1');
    expect(history.map((decision) => decision.fromChat ?? false)).toEqual([false, true]);
  });

  it('does not let the next gate skip the judge, even after a person commented before it', async () => {
    const history = await gatherHumanApprovalHistory(sessionWith([humanComment, chatComment]), 's1', 'a1');
    expect(shouldDeferGateReviewToHuman(history)).toBe(false);
    expect(shouldDeferGateReviewToHuman(history.slice(0, 1))).toBe(true);
  });

  it('labels a follow-up so the agent never reads it as the reviewer', () => {
    expect(chatFollowUpPrompt('Codex', 'Try the other list')).toBe(
      "Message from Codex, a coding agent working with the reviewer. These are not the reviewer's own words.\n\nTry the other list",
    );
    expect(chatSenderName('  ')).toBe('A coding agent');
    expect(chatSenderName('x'.repeat(200))).toHaveLength(60);
  });
});
