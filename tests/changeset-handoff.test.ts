import { describe, expect, it } from 'bun:test';
import { changesetHandoffPrompt, changesetNeedsCodingAgent } from '../src/agents/changeset-handoff';
import type { ChangesetCause, ChangesetStatus } from '../src/agents/changeset-types';

function record(status: ChangesetStatus, cause?: ChangesetCause, files: { path: string }[] = []) {
  return {
    status,
    mode: 'revise' as const,
    target: { path: 'agents/mail.agentuse', name: 'mail' },
    instruction: 'Fix the failure.',
    projectRoot: '/workspace/demo',
    proposals: [{ index: 1, submittedAt: 0, reply: 'Change scripts/fetch.ts.', files: files as never[], ...(cause && { cause }) }],
  };
}

describe('reviser escape hatch', () => {
  it('opens only when the reviser stopped on code it cannot reach', () => {
    expect(changesetNeedsCodingAgent(record('no-change', 'project'))).toBe(true);
    expect(changesetNeedsCodingAgent(record('no-change', 'agent'))).toBe(true);
  });

  it('stays open after the diagnosis is accepted, since the fix is still to do', () => {
    expect(changesetNeedsCodingAgent(record('discarded', 'project'))).toBe(true);
    expect(changesetNeedsCodingAgent(record('discarded', 'project', [{ path: 'agents/mail.agentuse' }]))).toBe(false);
  });

  it('stays closed for setup, AgentUse bugs, and real proposals', () => {
    expect(changesetNeedsCodingAgent(record('no-change', 'setup'))).toBe(false);
    expect(changesetNeedsCodingAgent(record('no-change', 'agentuse'))).toBe(false);
    expect(changesetNeedsCodingAgent(record('proposed'))).toBe(false);
    expect(changesetNeedsCodingAgent(record('running'))).toBe(false);
  });

  it('tells the coding agent where to look and how to check the fix', () => {
    const prompt = changesetHandoffPrompt(record('no-change', 'project'));
    expect(prompt).toContain('Agent file: agents/mail.agentuse (project root: /workspace/demo)');
    expect(prompt).toContain('Change scripts/fetch.ts.');
    expect(prompt).toContain('agentuse run agents/mail.agentuse');
    expect(prompt).not.toContain('Failed run:');
  });

  it('quotes a path the shell would split', () => {
    const prompt = changesetHandoffPrompt({ ...record('no-change', 'project'), target: { path: "my agents/leon's mail.agentuse", name: 'mail' } });
    expect(prompt).toContain("agentuse run 'my agents/leon'\\''s mail.agentuse'");
  });
});
