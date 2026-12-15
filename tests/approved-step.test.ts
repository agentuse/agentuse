import { describe, expect, it } from 'bun:test';
import { approvedStepRan } from '../src/session/approved-step';

describe('an approved step that already ran', () => {
  it('is found when a gate completed with an approval', () => {
    expect(approvedStepRan([{ status: 'completed', details: { decisionStatus: 'approved' } }])).toBe(true);
    expect(approvedStepRan([{ status: 'completed', details: { decisionStatus: 'approve' } }])).toBe(true);
  });

  it('counts one that failed, since it may have gone out first', () => {
    expect(approvedStepRan([{ status: 'error', details: { decisionStatus: 'approved' } }])).toBe(true);
  });

  it('is not found for comments, rejections or a gate still waiting', () => {
    expect(approvedStepRan([
      { status: 'completed', details: { decisionStatus: 'comment' } },
      { status: 'completed', details: { decisionStatus: 'rejected' } },
      { status: 'pending', details: { decisionStatus: 'approved' } },
      { status: 'completed' },
    ])).toBe(false);
  });
});
