import type { ChangesetCause, ChangesetRecord } from './changeset-types';

/**
 * The reviser only edits an agent and the scripts beside it. When it finds the
 * cause somewhere else, the dashboard hands the job to the person's own coding
 * agent. This builds what that coding agent is told, so the dashboard's copy
 * and the Terminal launch say the same thing.
 */

/** Causes a coding agent can act on. Setup needs the person; AgentUse bugs get a report. */
const HANDOFF_CAUSES: ReadonlySet<ChangesetCause> = new Set<ChangesetCause>(['project', 'agent']);

type HandoffRecord = Pick<ChangesetRecord, 'status' | 'mode' | 'target' | 'originSessionId' | 'instruction' | 'projectRoot' | 'proposals'>;

/**
 * True when the reviser stopped without a change and the cause is code a
 * coding agent could fix. Accepting that diagnosis closes the change set as
 * discarded, but the fix still has to happen, so the hand-off stays.
 */
export function changesetNeedsCodingAgent(record: Pick<ChangesetRecord, 'status' | 'proposals'>): boolean {
  const proposal = record.proposals.at(-1);
  if (!proposal?.cause || !HANDOFF_CAUSES.has(proposal.cause)) return false;
  if (record.status === 'no-change') return true;
  return record.status === 'discarded' && proposal.files.length === 0;
}

/** A path as one shell argument: plain when it can be, quoted when a space or quote would split it. */
function shellPath(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export function changesetHandoffPrompt(record: HandoffRecord): string {
  const proposal = record.proposals.at(-1);
  const agentPath = record.target?.path ?? 'the agent';
  const agentArg = record.target ? shellPath(record.target.path) : '<agent file>';
  const lines = [
    `An AgentUse agent needs a fix that the AgentUse reviser could not make, because the cause is outside the agent's own files.`,
    '',
    `Agent file: ${agentPath} (project root: ${record.projectRoot})`,
  ];
  if (record.originSessionId) {
    lines.push(`Failed run: ${record.originSessionId}. Read it with the AgentUse MCP server if you have it, or run: agentuse sessions show ${record.originSessionId} --json`);
  }
  lines.push('', `What the person asked the reviser: ${record.instruction.trim()}`);
  if (proposal?.diagnosis?.trim()) lines.push('', 'Reviser diagnosis:', proposal.diagnosis.trim());
  if (proposal?.reply?.trim()) lines.push('', 'Reviser recommendation:', proposal.reply.trim());
  lines.push(
    '',
    'Please:',
    '1. Confirm the cause from the evidence before changing anything.',
    '2. Fix it with the narrowest change that works, in the project code where it belongs.',
    `3. Before editing any .agentuse file, load the authoring rules with \`agentuse skills get core --full\` and \`agentuse skills get creator --full\`, and check the file afterwards with \`agentuse doctor ${agentArg}\`.`,
    `4. Run the agent again to check the fix: agentuse run ${agentArg}`,
  );
  return lines.join('\n');
}
