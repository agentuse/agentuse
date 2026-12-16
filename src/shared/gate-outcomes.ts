/**
 * What an approval tells the person about each answer: what a yes does, what a
 * change request does, what a no does, and what to look at first. The card, the
 * judge, Slack and the approval history all read it from here, so none of them
 * can show the person something the judge did not see.
 *
 * Browser-safe: imported by the serve web bundle, so no Node APIs.
 */

import { repairEscapedText } from '../utils/display-text';

export interface GateOutcomes {
  onApprove?: string;
  onReject?: string;
  checkFirst?: string;
}

/** True of every approval, so no agent has to write it. */
export const ON_CHANGES = 'The agent redoes it and asks you again.';
export const DEFAULT_ON_REJECT = 'The agent stops. None of this happens.';

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? repairEscapedText(value.trim()) : undefined;

export function readGateOutcomes(input: Record<string, unknown>): GateOutcomes {
  const onApprove = text(input.on_approve);
  const onReject = text(input.on_reject);
  const checkFirst = text(input.check_first);
  return {
    ...(onApprove && { onApprove }),
    ...(onReject && { onReject }),
    ...(checkFirst && { checkFirst }),
  };
}

/** The same lines as Markdown, for every surface that shows text. */
export function gateOutcomesMarkdown(outcomes: GateOutcomes): string {
  return [
    outcomes.onApprove && `**If you approve:** ${outcomes.onApprove}`,
    outcomes.onReject && `**If you reject:** ${outcomes.onReject}`,
    outcomes.checkFirst && `**Check first:** ${outcomes.checkFirst}`,
  ].filter(Boolean).join('\n');
}
