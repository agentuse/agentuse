import { describe, expect, it } from 'bun:test';
import { fingerprintText } from '../src/verify/candidates';
import { renderToString } from 'preact-render-to-string';
import { LogEntry, logEntryPropsEqual, type LogEntryProps } from '../src/cli/serve/web/components/log-entry';
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  clampSidebarWidth,
  isSidebarToggleShortcut,
  navigationPageForPath,
  navigationPageForShortcut,
  NAVIGATION_ORDER,
} from '../src/cli/serve/web/components/app-shell';
import { shellSessionsFromRows } from '../src/cli/serve/web/hooks/use-shell-sessions';
import { pendingNewestFirst, PendingApprovalGroups, PendingApprovalRow } from '../src/cli/serve/web/components/pending-approval-card';
import { StoreTable, type StoreTableColumn } from '../src/cli/serve/web/components/store-table';
import { ChangeBox } from '../src/cli/serve/web/components/change-box';
import { CodingAgentActivityLine, RunChatButton, RunChatStatusLine } from '../src/cli/serve/web/components/run-chat-status';
import { CodingAgents } from '../src/cli/serve/web/routes/home';
import { EveryTimePrompt } from '../src/cli/serve/web/components/every-time-prompt';
import { DecisionDialog } from '../src/cli/serve/web/components/comment-dialog';
import { escapeHtml, renderLogContentValue, renderMarkdownBlock } from '../src/cli/serve/web/lib/content-html';
import { parseChartSpec } from '../src/cli/serve/web/lib/chart-svg';
import { highlightJsonSource } from '../src/cli/serve/web/lib/json-highlight';
import { displayAgentName, isDebugLog, latestReviewerComment, logEntrySignature } from '../src/cli/serve/web/lib/format';
import { aggregateToolStats, collapseTrailingRunErrors, displaySessionStatus, failedSessionEntry, hasActionableApproval, headerTokenUsage, isActionableApproval, isBackgroundSessionActionFailure, matchesLogFilter, nestedCallIdsToExpand, reconcileSessionNotice, SessionIdCopy, sessionLogMatches, sessionLogSearchTerms, nowCardLabel, sessionPageMode, sessionFailureHeadline, sessionResumeMode, sessionRunControls, sessionStatusWord, shouldExpandForNestedSearch, shouldShowResultNotice, withoutQueuedApproval, workingSessionEntry } from '../src/cli/serve/web/routes/session-detail';
import { tokenUsageMetaItems } from '../src/cli/serve/web/components/token-usage-strip';
import { dayLabel, Highlight, outputPreview, sessionPurposeLabel, sessionRepeatRunPath, SessionListItem, statusDot } from '../src/cli/serve/web/routes/sessions-list';
import { formatElapsedClock, formatElapsedShort, formatElapsedWithSeconds } from '../src/cli/serve/web/lib/format';
import { labelFor, suspendedGateKinds } from '../src/cli/serve/web/hooks/use-live-home';
import { formatUntil, scheduleRunFinder } from '../src/cli/serve/web/routes/schedules';
import type { SerializedSchedule } from '../src/scheduler';
import {
  isAttentionSessionDismissed,
  withDismissedAttentionSession,
  withoutDismissedAttentionSession,
  withoutPendingApproval,
} from '../src/cli/serve/web/hooks/use-global-approvals';
import type { AgentRow, ApprovalsListPayload, SessionRow } from '../src/cli/serve/web/lib/api';
import type { ApprovalLogEntry } from '../src/cli/serve/types';
import { term, termTitle } from '../src/cli/serve/web/lib/terms';
import { AgentGraphView } from '../src/cli/serve/web/components/agent-graph-view';
import { SchedulePill } from '../src/cli/serve/web/components/schedule-pill';
import { statusBadge, LearningsHeadline, TidyResultView } from '../src/cli/serve/web/components/learnings-panel';
import { TidyProgressView } from '../src/cli/serve/web/routes/learnings-tidy';
import { sessionContextFetchKey } from '../src/cli/serve/web/routes/session-context';
import { learningsTidyHref } from '../src/cli/serve/web/lib/links';
import type { LearningSummary, SessionLearning, TidyResult } from '../src/cli/serve/web/lib/api';
import { firstAgentRunTutorialCopy, RecentJobRow, recentJobSummary, revisionContextSession } from '../src/cli/serve/web/routes/agent-detail';
import {
  isTerminalInternalAgentSessionStatus,
  mergeInternalAgentJob,
} from '../src/cli/serve/web/hooks/use-internal-agent-job';
import { DraftAnswerComposer, pendingDraftQuestion } from '../src/cli/serve/web/components/draft-answer-composer';
import { DraftThread, groupDraftTurns } from '../src/cli/serve/web/components/draft-thread';
import { ProjectFolderField } from '../src/cli/serve/web/components/project-folder-field';
import { ProjectsSettingsGroup } from '../src/cli/serve/web/components/project-settings';
import { AgentRevisionLauncher, AgentRevisionStopButton, revisionLabel, revisionOriginAction, revisionOriginDescription, revisionReturnHref } from '../src/cli/serve/web/components/agent-revision';

const noop = () => {};

describe('agent detail revision entry', () => {
  const row = (sessionId: string, status: string, project = 'support'): SessionRow => ({
    sessionId,
    project,
    agent: { id: 'triage', name: 'Triage', filePath: '/project/triage.agentuse' },
    status,
    trigger: 'manual',
    createdAt: 1,
    updatedAt: 1,
  });

  it('uses the newest completed or approval-paused job from the current project', () => {
    expect(revisionContextSession([
      row('live', 'running'),
      row('other', 'completed', 'other-project'),
      row('paused', 'suspended'),
      row('done', 'completed'),
    ], 'support')?.sessionId).toBe('paused');
    expect(revisionContextSession([row('live', 'running')], 'support')).toBeNull();
  });
});

describe('agent revision entry', () => {
  it('explains that a no-change diagnosis must be reviewed before another revision', () => {
    const revision = { status: 'no-change' as const, mode: 'fix' as const, targetAgentName: 'Support triage' };
    expect(revisionLabel(revision)).toBe('Revision needs review');
    expect(revisionOriginDescription(revision)).toBe('Review this diagnosis before starting another revision.');
    expect(revisionOriginAction(revision, true)).toBe('Review diagnosis');
    const accepted = { ...revision, status: 'accepted' as const };
    expect(revisionLabel(accepted)).toBe('No change needed');
    expect(revisionOriginDescription(accepted)).toBe('The reviser found nothing to change. Read its diagnosis, or start another revision.');
    expect(revisionOriginAction(accepted, false)).toBe('View revision');
  });

  it('names the evidence a running revision works from', () => {
    const fromRun = { status: 'running' as const, targetAgentName: 'Support triage', originSessionId: '01ORIGIN' };
    expect(revisionOriginDescription(fromRun)).toBe('Revising Support triage from this run.');
    const fromSource = { status: 'running' as const, targetAgentName: 'Support triage' };
    expect(revisionOriginDescription(fromSource)).toBe('Revising Support triage from its current source.');
  });

  it('sends a closed-out revision back to the agent page when it had no run', () => {
    expect(revisionReturnHref({ originSessionId: '01ORIGIN', projectId: 'support', targetAgentRunPath: 'agents/a.agentuse' }, 'support'))
      .toBe('/sessions/01ORIGIN?project=support');
    expect(revisionReturnHref({ projectId: 'support', targetAgentRunPath: 'agents/a.agentuse' }))
      .toBe('/agents/support/agents/a.agentuse');
    expect(revisionReturnHref({ projectId: 'support' })).toBe('/agents');
  });

  it('does not expose a revision action until existing revision history is known', () => {
    const html = renderToString(<AgentRevisionLauncher
      ended
      context={{
        sessionId: 'session-1',
        projectId: 'support',
        projectPath: '/project',
        agentName: 'Support triage',
        agentFilePath: '/project/support-triage.agentuse',
        model: 'openai:gpt-5.6-luna',
        sessionStatus: 'error',
        errorCode: 'INCOMPLETE',
      }}
    />);

    expect(html).not.toContain('Fix or improve agent…');
    expect(html).not.toContain('Fix a problem');
    expect(html).not.toContain('Agent revision');
  });

  it('styles the reviser form fields for the side panel', async () => {
    const css = await Bun.file(new URL('../src/cli/serve/web/styles/app.css', import.meta.url)).text();
    const fieldRules = css.slice(
      css.indexOf('.agent-revision-field textarea,'),
      css.indexOf('.agent-revision-models {'),
    );
    expect(fieldRules).toContain('font-weight: var(--weight-normal);');
  });

  it('opens the reviser in the side panel, not a form or popup on the page', async () => {
    const context = {
      sessionId: 'session-1',
      projectId: 'support',
      projectPath: '/project',
      agentName: 'Support triage',
      agentFilePath: '/project/support-triage.agentuse',
      model: 'openai:gpt-5.6-luna',
      sessionStatus: 'error' as const,
      errorCode: 'INCOMPLETE',
    };
    const html = renderToString(<AgentRevisionLauncher ended hideTrigger context={context} />);
    expect(html).not.toContain('agent-revision-form-body');
    const launcher = await Bun.file(new URL('../src/cli/serve/web/components/agent-revision.tsx', import.meta.url)).text();
    expect(launcher).toContain('openRevisePanel(');
    const sessionDetail = await Bun.file(new URL('../src/cli/serve/web/routes/session-detail.tsx', import.meta.url)).text();
    expect(sessionDetail).not.toContain('presentation="dialog"');
  });

  it('gives a running internal revision an explicit stop control', () => {
    const ready = renderToString(<AgentRevisionStopButton busy={false} onStop={noop} />);
    const stopping = renderToString(<AgentRevisionStopButton busy onStop={noop} />);

    expect(ready).toContain('class="agent-revision-stop"');
    expect(ready).toContain('title="Stop this revision session"');
    expect(ready).toContain('<rect x="6" y="6" width="12" height="12" rx="2"></rect>');
    expect(ready).toContain('Stop revision');
    expect(stopping).toContain('disabled');
    expect(stopping).toContain('aria-busy="true"');
    expect(stopping).toContain('Stopping…');
  });
});

describe('project settings', () => {
  it('keeps the Projects tab focused on attaching a directory', () => {
    const html = renderToString(<ProjectsSettingsGroup />);

    expect(html).toContain('Add project');
    expect(html).toContain('Choose a folder or enter its path');
    expect(html).not.toContain('Start onboarding again');
  });

  it('shows the shared native folder action only when available', () => {
    const withPicker = renderToString(<ProjectFolderField
      id="project-path"
      value=""
      pickerAvailable
      onChange={noop}
    />);
    const withoutPicker = renderToString(<ProjectFolderField
      id="project-path"
      value=""
      pickerAvailable={false}
      onChange={noop}
    />);

    expect(withPicker).toContain('Choose folder…');
    expect(withoutPicker).not.toContain('Choose folder…');
  });
});

describe('first-agent run spotlight', () => {
  it('finishes immediately when the agent has no schedule', () => {
    expect(firstAgentRunTutorialCopy(false)).toEqual({ progress: null, action: 'Done' });
  });

  it('continues to schedule guidance when the agent has a schedule', () => {
    expect(firstAgentRunTutorialCopy(true)).toEqual({ progress: '1 of 2', action: 'Next' });
  });
});

describe('onboarding session completion', () => {
  it('uses terminal session events to trigger final-result retrieval', () => {
    expect(isTerminalInternalAgentSessionStatus('running')).toBe(false);
    expect(isTerminalInternalAgentSessionStatus('suspended')).toBe(false);
    expect(isTerminalInternalAgentSessionStatus('completed')).toBe(true);
    expect(isTerminalInternalAgentSessionStatus('error')).toBe(true);
    expect(isTerminalInternalAgentSessionStatus('timeout')).toBe(true);
  });

  it('preserves the session capability token across persisted job refreshes', () => {
    const current = {
      id: 'creator-session', sessionId: 'creator-session', projectId: 'demo',
      kind: 'agent-creation' as const, status: 'running' as const, phase: 'preparing' as const,
      model: 'openai:gpt-5.6-sol', createdAt: 1, sessionToken: 'view-token',
    };
    const refreshed = { ...current, phase: 'running' as const, sessionToken: undefined };
    expect(mergeInternalAgentJob(current, refreshed).sessionToken).toBe('view-token');
  });
});

describe('draft Changes thread', () => {
  const step = (id: string, type: string, title: string, time: number): ApprovalLogEntry =>
    ({ id, type, title, time, ...(type === 'tool' ? { tool: title, status: 'completed' } : {}) });

  it('splits turns on the continue prompt and pairs them with their bubbles', () => {
    const entries: ApprovalLogEntry[] = [
      { id: 'd', type: 'log', level: 'debug', title: 'telemetry noise' },
      step('a', 'tool', 'skill_load', 1_000),
      step('b', 'tool', 'submit_agent_source', 4_000),
      { id: 'c', type: 'text', title: 'User response', message: 'make it shorter' },
      step('e', 'tool', 'submit_agent_source', 9_000),
    ];
    const groups = groupDraftTurns(entries, [
      { reply: 'Created it' },
      { request: 'make it shorter', reply: 'Shortened it' },
    ]);

    expect(groups).toHaveLength(2);
    // The continue marker itself is a boundary, not a step, and debug noise
    // never reaches the thread.
    expect(groups[0]!.steps.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(groups[1]!.steps.map((entry) => entry.id)).toEqual(['e']);
    expect(groups[0]!.turn?.reply).toBe('Created it');
    expect(groups[1]!.turn?.request).toBe('make it shorter');
  });

  it('keeps a turn with no steps yet, so a fresh request still shows its bubble', () => {
    const groups = groupDraftTurns([], [{ reply: 'Created it' }, { request: 'change it' }]);
    expect(groups).toHaveLength(2);
    expect(groups[1]!.turn?.request).toBe('change it');
    expect(groups[1]!.steps).toEqual([]);
  });

  it('renders the steps between the bubbles', () => {
    const html = renderToString(<DraftThread
      turns={[{ reply: 'Created it' }]}
      entries={[step('a', 'tool', 'skill_load', 1_000), step('b', 'tool', 'submit_agent_source', 12_000)]}
      running={false}
      sessionId="creator-session"
      projectId="demo"
      token="view-token"
    />);

    expect(html).toContain('2 steps');
    // Gaps between log timestamps are not a measure of active execution.
    expect(html).not.toContain('11s');
    expect(html).toContain('Created it');
  });

  it('shows source context once as an agent bubble before the first user request', () => {
    const html = renderToString(<DraftThread
      turns={[{ reply: 'First reply' }, { request: 'Follow-up request', reply: 'Second reply' }]}
      entries={[]}
      running={false}
      sessionId="reviser-session"
      projectId="demo"
      token={undefined}
      leadContext={<p>Source session context</p>}
      leadRequest="Initial user request"
    />);

    expect(html).toContain('class="draft-exchange-reply is-context"');
    expect(html.split('Source session context')).toHaveLength(2);
    expect(html.indexOf('Source session context')).toBeLessThan(html.indexOf('Initial user request'));
    expect(html.indexOf('Initial user request')).toBeLessThan(html.indexOf('First reply'));
    expect(html.indexOf('First reply')).toBeLessThan(html.indexOf('Follow-up request'));
  });

  it('attaches the reply footer to the newest reply only', () => {
    const html = renderToString(<DraftThread
      turns={[{ reply: 'First reply' }, { request: 'Why?', reply: 'Report this to AgentUse.' }]}
      entries={[]}
      running={false}
      sessionId="reviser-session"
      projectId="demo"
      token={undefined}
      replyFooter={<a href="https://example.test/report">Report to AgentUse</a>}
    />);

    expect(html.split('draft-exchange-reply-footer')).toHaveLength(2);
    expect(html.indexOf('Report this to AgentUse.')).toBeLessThan(html.indexOf('draft-exchange-reply-footer'));
  });

  it('moves current question options out of the thread and into the composer', () => {
    const gate: ApprovalLogEntry = {
      id: 'gate', type: 'tool', tool: 'await_human', title: 'Choose a fix', status: 'pending',
      details: { resumeToken: 'current-gate', options: [
        { id: 'leave', label: 'Leave unchanged', recommended: true },
        { id: 'fix', label: 'Fix tooling failures' },
      ] },
    };
    const markup = (status: string, resumeToken: string, viewOnly = false) => renderToString(<DraftThread
      turns={[{ reply: 'Earlier proposal' }]}
      entries={[gate]}
      running={false}
      sessionId="creator-session"
      projectId="demo"
      token="view-token"
      status={status}
      approval={{ currentResumeToken: resumeToken, viewOnly } as import('../src/cli/serve/types').ApprovalPageInfo}
    />);
    const active = markup('waiting', 'current-gate');
    expect(active).toContain('Choose a fix');
    expect(active).not.toContain('Options to pick from');
    expect(active).not.toContain('data-actions-row');
    const approval = { currentResumeToken: 'current-gate' } as import('../src/cli/serve/types').ApprovalPageInfo;
    expect(pendingDraftQuestion([gate], approval, 'waiting')).toBe(gate);
    expect(pendingDraftQuestion([gate], approval, 'resuming')).toBeUndefined();
    expect(pendingDraftQuestion([gate], { ...approval, viewOnly: true }, 'waiting')).toBeUndefined();
    expect(pendingDraftQuestion([gate], { ...approval, currentResumeToken: 'new-gate' }, 'waiting')).toBeUndefined();
    const composer = renderToString(<DraftAnswerComposer entry={gate} sessionId="creator-session"
      projectId="demo" token="view-token" onAnswered={() => {}} onShowContext={() => {}} />);
    expect(composer).toContain('role="radiogroup"');
    expect(composer).toContain('value="leave" checked');
    expect(composer).toContain('Write a different answer');
    expect(composer).toContain('Send answer');
    expect(markup('waiting', 'old-gate')).not.toContain('data-actions-row');
    expect(markup('resuming', 'current-gate')).not.toContain('data-actions-row');
    expect(markup('waiting', 'current-gate', true)).not.toContain('data-actions-row');
  });

  it('requires an explicit pick when no option is recommended', () => {
    const entry: ApprovalLogEntry = { id: 'gate', type: 'tool', tool: 'await_human', status: 'pending',
      details: { resumeToken: 'gate', prompt: 'Choose one', options: [{ id: 'a', label: 'First' }, { id: 'b', label: 'Second' }] } };
    const html = renderToString(<DraftAnswerComposer entry={entry} sessionId="session" projectId="demo"
      token={undefined} onAnswered={() => {}} onShowContext={() => {}} />);
    expect(html).not.toContain(' checked');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Send answer<\/button>/);
  });

  it('supports ordinary approvals without presenting an empty options group', () => {
    const entry: ApprovalLogEntry = { id: 'gate', type: 'approval', status: 'pending',
      details: { resumeToken: 'gate', prompt: 'Proceed with this change?' } };
    const html = renderToString(<DraftAnswerComposer entry={entry} sessionId="session" projectId="demo"
      token={undefined} onAnswered={() => {}} onShowContext={() => {}} />);
    expect(html).not.toContain('Options to pick from');
    expect(html).toContain('Reply with feedback');
    expect(html).toContain('>Approve</button>');
  });

  it('says nothing has been asked for yet when the thread is empty', () => {
    const html = renderToString(<DraftThread
      turns={[]}
      entries={[]}
      running
      sessionId="creator-session"
      projectId="demo"
      token={undefined}
      emptyHint="The creator is working."
    />);
    expect(html).toContain('The creator is working.');
  });
});

describe('session log search', () => {
  const entry: ApprovalLogEntry = {
    id: 'log-1',
    type: 'tool',
    title: 'Publish approved reply',
    tool: 'post_to_substack',
    status: 'completed',
    message: 'The public reply was verified.',
    details: { input: '{"channel":"Substack"}', output: '{"url":"https://example.com/reply"}' },
  };

  it('matches visible log text and tool details case-insensitively', () => {
    expect(sessionLogMatches(entry, 'APPROVED')).toBe(true);
    expect(sessionLogMatches(entry, 'substack reply')).toBe(true);
    expect(sessionLogMatches(entry, 'example.com')).toBe(true);
  });

  it('includes nested sub-agent cards rendered inside a log entry', () => {
    const delegated = {
      ...entry,
      subagentSession: { children: [{ agent: { name: 'Reply Judge' } }] },
    } as unknown as ApprovalLogEntry;
    expect(sessionLogMatches(delegated, 'reply judge')).toBe(true);
  });

  it('keeps a Code Mode parent visible when only a nested call matches the search or error filter', () => {
    const nested: ApprovalLogEntry = {
      id: 'nested-write', type: 'tool', tool: 'store_create', title: 'Create private note',
      status: 'error', message: 'Duplicate key: nested-only-token', parentCallId: 'code-exec-1',
    };

    expect(sessionLogMatches(entry, 'nested-only-token', [nested])).toBe(true);
    expect(matchesLogFilter(entry, 'errors', [nested])).toBe(true);
    expect(matchesLogFilter(entry, 'errors')).toBe(false);
  });

  it('opens a matching Code Mode parent so the nested search result is rendered', () => {
    const nested: ApprovalLogEntry = {
      id: 'nested-result', type: 'tool', tool: 'store_create', title: 'Create note',
      status: 'completed', message: 'Saved nested-only-token', parentCallId: 'code-exec-1',
    };
    const parent: ApprovalLogEntry = {
      id: 'code-exec-1', callId: 'code-exec-1', type: 'tool', tool: 'code_exec', title: 'Run program', status: 'completed',
    };
    const expanded = shouldExpandForNestedSearch('nested-only-token', [nested]);
    const expandedChildren = nestedCallIdsToExpand('nested-only-token', 'all', [nested]);
    const html = renderToString(<LogEntry
      entry={parent}
      nestedCalls={[nested]}
      expanded={expanded}
      forceExpandedNestedCallIds={expandedChildren}
      showActions={false}
      actionsDisabled={false}
      onToggle={noop}
      onAction={noop}
    />);

    expect(expanded).toBe(true);
    expect(html).toContain('log-nested-calls');
    expect(html).toContain('nested-only-token');
    expect(html.match(/aria-expanded="true"/g)).toHaveLength(2);
    expect(shouldExpandForNestedSearch('', [nested])).toBe(false);
  });

  it('opens a failed nested call when the Errors filter keeps its parent', () => {
    const failed: ApprovalLogEntry = {
      id: 'nested-failure', type: 'tool', tool: 'store_create', title: 'Create note',
      status: 'failed', message: 'Write failed', parentCallId: 'code-exec-2', details: { input: '{}', output: 'failure' },
    };
    const parent: ApprovalLogEntry = {
      id: 'code-exec-2', callId: 'code-exec-2', type: 'tool', tool: 'code_exec', title: 'Run program', status: 'completed',
    };
    const expandedChildren = nestedCallIdsToExpand('', 'errors', [failed]);
    const html = renderToString(<LogEntry
      entry={parent}
      nestedCalls={[failed]}
      expanded={expandedChildren.size > 0}
      forceExpandedNestedCallIds={expandedChildren}
      showActions={false}
      actionsDisabled={false}
      onToggle={noop}
      onAction={noop}
    />);

    expect(matchesLogFilter(parent, 'errors', [failed])).toBe(true);
    expect(expandedChildren).toEqual(new Set(['nested-failure']));
    expect(html).toContain('Write failed');
    expect(html.match(/aria-expanded="true"/g)).toHaveLength(2);
  });

  it('rerenders an expanded Code Mode parent when forced nested expansion clears', () => {
    const nested: ApprovalLogEntry = {
      id: 'nested-result', type: 'tool', tool: 'store_create', title: 'Create note',
      status: 'completed', message: 'Saved nested-only-token', parentCallId: 'code-exec-3',
    };
    const parent: ApprovalLogEntry = {
      id: 'code-exec-3', callId: 'code-exec-3', type: 'tool', tool: 'code_exec', title: 'Run program', status: 'completed',
    };
    const base = {
      entry: parent,
      nestedCalls: [nested],
      expanded: true,
      showActions: false,
      actionsDisabled: false,
      projectId: undefined,
      sessionId: 'session-1',
      token: undefined,
      onToggle: noop,
      onAction: noop,
    } satisfies LogEntryProps;

    const matching = { ...base, forceExpandedNestedCallIds: new Set(['nested-result']) };
    const cleared = { ...base, forceExpandedNestedCallIds: new Set<string>() };

    // The parent is already open in both states. Its memo comparison still has
    // to detect the child transition or the nested row remains stale and open.
    expect(logEntryPropsEqual(matching, cleared)).toBe(false);
    expect(renderToString(<LogEntry {...cleared} />).match(/aria-expanded="true"/g)).toHaveLength(1);
  });

  it('requires every word and treats a blank query as unfiltered', () => {
    expect(sessionLogMatches(entry, 'substack missing')).toBe(false);
    expect(sessionLogMatches(entry, '   ')).toBe(true);
  });

  it('normalizes and de-duplicates highlight terms', () => {
    expect(sessionLogSearchTerms('  Judge JUDGE reply  ')).toEqual(['judge', 'reply']);
  });
});

describe('nested Code Mode log styling', () => {
  it('scopes parent status and interaction styling to each row', async () => {
    const css = await Bun.file(new URL('../src/cli/serve/web/styles/app.css', import.meta.url)).text();

    expect(css).toContain('.log-item.error > .log-head .log-marker');
    expect(css).toContain('.log-item.completed > .log-head .log-marker');
    expect(css).toContain('.log-item.resuming > .log-head .log-marker');
    expect(css).toContain('.log-item.error > .log-head .log-title');
    expect(css).toContain('.log-item.streaming > .log-main > .log-content .content-markdown');
    expect(css).toContain('.log-expand-toggle:hover .log-title');
    expect(css).toContain('.log-expand-toggle:focus-visible .log-title');
    expect(css).not.toContain('.log-item.completed .log-marker, .log-item.approved .log-marker');
    expect(css).not.toContain('.log-item.resuming .log-marker');
    expect(css).not.toContain('.log-item.error .log-title');
    expect(css).not.toContain('.log-item.streaming .log-content .content-markdown');
  });

  it('keeps expandable log headers out of approval button styling at every interaction state', async () => {
    const css = await Bun.file(new URL('../src/cli/serve/web/styles/app.css', import.meta.url)).text();

    expect(css).toContain('button:where(:not(.icon-btn):not(.palette-trigger):not(.log-expand-toggle))');
    expect(css).toContain('button:not(.log-expand-toggle):hover');
    expect(css).toContain('button:not(.log-expand-toggle):active');
    expect(css).toContain('.log-expand-toggle:focus-visible');
  });
});

describe('displayAgentName', () => {
  it('prefers a human name and falls back to the agent filename', () => {
    expect(displayAgentName('X Engage Reply', '/agents/x/x-engage-reply.agentuse', 'agents-x-growth')).toBe('X Engage Reply');
    expect(displayAgentName('', '/agents/x/x-engage-reply.agentuse', 'agents-x-growth')).toBe('x-engage-reply');
    expect(displayAgentName('agents-x-growth', '/agents/x/x-engage-reply.agentuse', 'agents-x-growth')).toBe('x-engage-reply');
  });
});

describe('agent recent jobs', () => {
  it('turns a Markdown final response into a compact outcome summary', () => {
    expect(recentJobSummary('# Finished\n\n- Added retry handling\n- [Tests pass](https://example.com)')).toBe(
      'Finished Added retry handling Tests pass',
    );
    expect(recentJobSummary('A long response', 6)).toBe('A long…');
  });

  it('renders the response as the job summary with the full session one click away', () => {
    const html = renderToString(<RecentJobRow row={{
      project: 'demo',
      sessionId: '1234567890abcdef',
      agent: { id: 'agents/reviewer', name: 'Reviewer' },
      status: 'completed',
      trigger: 'manual',
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now() - 30_000,
      finalResponse: 'Implemented retry handling and added coverage.',
    }} />);

    expect(html).toContain('class="job-row"');
    expect(html).toContain('Implemented retry handling and added coverage.');
    expect(html).toContain('Full response');
    expect(html).toContain('Open job');
    expect(html).toContain('/sessions/1234567890abcdef?project=demo');
  });

  it('shows useful live-state copy before a final response exists', () => {
    const html = renderToString(<RecentJobRow row={{
      project: 'demo',
      sessionId: 'live-session',
      agent: { id: 'agents/reviewer', name: 'Reviewer' },
      status: 'running',
      trigger: 'schedule',
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now(),
    }} />);

    expect(html).toContain('class="job-row live"');
    expect(html).toContain('This job is running. Its response will appear here when available.');
    expect(html).not.toContain('Full response');
  });
});

describe('PendingApprovalRow', () => {
  const base = {
    project: 'demo', agentId: 'agents-x-growth', agentName: '',
    agentFilePath: '/agents/x/x-engage-reply.agentuse', status: 'pending' as const, sessionStatus: 'suspended',
  };

  it('renders the shared Home/Approvals one-line pending row', () => {
    const now = Date.now();
    const html = renderToString(<PendingApprovalRow now={now} row={{
      ...base, sessionId: 'session-1', risk: 'Posting is public.', summary: 'Pick a reply.',
      hasOptions: true, suspendedAt: now - 60_000,
    }} />);

    expect(html).toContain('class="pending-row"');
    expect(html).toContain('x-engage-reply');
    expect(html).toContain('Pick a reply.');
    expect(html).toContain('>pick<');
    expect(html).toContain('tone-fresh');
    expect(html).toContain('review →');
    // Risk is tooltip-only unless the caller asks for the grey line.
    expect(html).not.toContain('pending-row-risk');
    expect(html).toContain('title="Posting is public.');
  });

  it('groups by agent, most recent first, with a risk line and a revised tag', () => {
    const now = Date.now();
    const day = 86_400_000;
    const html = renderToString(<PendingApprovalGroups now={now} rows={[
      { ...base, sessionId: 'fresh', summary: 'New slate.', suspendedAt: now - 60_000 },
      { ...base, sessionId: 'old', agentFilePath: '/agents/li/linkedin-ai-news.agentuse', summary: 'Same slate, revised as instructed.', risk: 'Auto-publishes Monday.', suspendedAt: now - 3 * day },
      { ...base, sessionId: 'mid', summary: 'Another reply.', suspendedAt: now - 2 * day },
    ]} />);

    // The agent with the newest gate comes first; its own gates are newest first.
    expect(html.indexOf('x-engage-reply')).toBeLessThan(html.indexOf('linkedin-ai-news'));
    expect(html.indexOf('New slate.')).toBeLessThan(html.indexOf('Another reply.'));
    expect(html).toContain('×2');
    expect(html).toContain('>revised<');
    expect(html).toContain('tone-stale');
    expect(html).toContain('pending-row-risk">Auto-publishes Monday.');
  });

  it('shows the server-counted round instead of the revised heuristic', () => {
    const now = Date.now();
    const html = renderToString(<PendingApprovalGroups now={now} rows={[
      { ...base, sessionId: 'r3', summary: 'Same slate, revised as instructed.', round: 3, suspendedAt: now - 60_000 },
      { ...base, sessionId: 'r1', summary: 'Fresh gate.', round: 1, suspendedAt: now - 30_000 },
    ]} />);
    expect(html).toContain('>round 3<');
    expect(html).toContain('sent back 2 times with changes');
    expect(html).not.toContain('>revised<');
    expect(html.match(/pending-row-tag revised/g)).toHaveLength(1);
  });

  it('labels feedback-only strict review gates as needing revision', () => {
    const html = renderToString(<PendingApprovalRow now={Date.now()} row={{
      ...base,
      sessionId: 'strict-review',
      prompt: 'Revision needs your input',
      needsRevisionGuidance: true,
    }} />);

    expect(html).toContain('>revision needed<');
    expect(html).toContain('Revision needs your input');
    expect(html).not.toContain('>pick<');
  });

  it('orders home pending gates newest first and leaves missing timestamps last', () => {
    const rows = [
      { ...base, sessionId: 'old', suspendedAt: 100 },
      { ...base, sessionId: 'unknown' },
      { ...base, sessionId: 'new', suspendedAt: 300 },
      { ...base, sessionId: 'fallback', createdAt: 200 },
    ];

    expect(pendingNewestFirst(rows).map((row) => row.sessionId)).toEqual([
      'new',
      'fallback',
      'old',
      'unknown',
    ]);
    expect(rows.map((row) => row.sessionId)).toEqual(['old', 'unknown', 'new', 'fallback']);
  });

  it('leaves Home untouched: no anchors, no expiry pill, no group aside', () => {
    const now = Date.now();
    const html = renderToString(<PendingApprovalGroups now={now} rows={[
      { ...base, sessionId: 'one', summary: 'Send it.', suspendedAt: now - 60_000, expiresAt: now + 60 * 60_000 },
    ]} />);

    expect(html).not.toContain('id="gate-');
    expect(html).not.toContain('pending-row-expires');
    expect(html).not.toContain('has-expiry');
  });

  it('anchors each group and shows a deadline pill when the approvals page asks', () => {
    const now = Date.now();
    const html = renderToString(<PendingApprovalGroups
      now={now}
      order="stalest"
      anchored
      showExpiry
      groupAside={(group) => <span class="pending-group-record">asked {group.rows.length}</span>}
      rows={[
        { ...base, sessionId: 'soon', summary: 'Send it.', suspendedAt: now - 60_000, expiresAt: now + 40 * 60_000 },
      ]}
    />);

    expect(html).toContain('id="gate-demo-x-engage-reply"');
    expect(html).toContain('has-expiry');
    expect(html).toContain('pending-row-expires urgent');
    expect(html).toContain('expires 40m');
    expect(html).toContain('asked 1');
  });
});

describe('SchedulePill', () => {
  it('shows the cron expression and wires the human cadence to a hover/focus tooltip', () => {
    const html = renderToString(
      <SchedulePill
        class="chip status"
        schedule="0 9 * * 1-5"
        human="At 09:00 AM, Monday through Friday"
      />
    );

    expect(html).toContain('>0 9 * * 1-5</span>');
    expect(html).toContain('aria-label="0 9 * * 1-5 — At 09:00 AM, Monday through Friday"');
    expect(html).toContain('tabindex="0"');
    expect(html).not.toContain('title=');
    expect(html).not.toContain('>At 09:00 AM, Monday through Friday</span>');
  });

  it('falls back to the schedule when no human description is available', () => {
    const html = renderToString(<SchedulePill schedule="*/15 * * * *" />);

    expect(html).toContain('aria-label="*/15 * * * *"');
    expect(html).toContain('tabindex="0"');
  });

  it('makes a paused schedule explicit without hiding its cadence', () => {
    const html = renderToString(
      <SchedulePill schedule="0 9 * * 1" human="At 09:00 AM, only on Monday" enabled={false} />
    );

    expect(html).toContain('schedule-pill is-paused');
    expect(html).toContain('aria-label="Paused schedule — 0 9 * * 1 — At 09:00 AM, only on Monday"');
    expect(html).toContain('schedule-pill-state">Paused</span>');
    expect(html).toContain('>0 9 * * 1</span>');
  });
});

describe('serve.terms display nouns', () => {
  const withTerms = (terms: Record<string, string>, fn: () => void) => {
    (globalThis as Record<string, unknown>).window = { __AGENTUSE_TERMS__: terms };
    try {
      fn();
    } finally {
      delete (globalThis as Record<string, unknown>).window;
    }
  };

  it('falls back to technical nouns without config (and without window)', () => {
    expect(term('project')).toBe('project');
    expect(term('project', 2)).toBe('projects');
    expect(termTitle('folder', 2)).toBe('Folders');
  });

  it('renders configured nouns with naive pluralization', () => {
    withTerms({ project: 'department' }, () => {
      expect(term('project')).toBe('department');
      expect(term('project', 6)).toBe('departments');
      expect(termTitle('project', 2)).toBe('Departments');
      expect(term('folder')).toBe('folder');
    });
  });

  it('honors an explicit singular|plural escape', () => {
    withTerms({ project: 'company|companies' }, () => {
      expect(term('project')).toBe('company');
      expect(term('project', 3)).toBe('companies');
      expect(termTitle('project', 3)).toBe('Companies');
    });
  });

  it('ignores blank configured values', () => {
    withTerms({ project: '   ' }, () => {
      expect(term('project', 2)).toBe('projects');
    });
  });
});

describe('Application sidebar navigation', () => {
  it('maps the home and primary route families to stable destinations', () => {
    expect(navigationPageForPath('/')).toBe('home');
    expect(navigationPageForPath('/agents/demo/reviewer')).toBe('agents');
    expect(navigationPageForPath('/learnings/tidy')).toBe('agents');
    expect(navigationPageForPath('/sessions/session-1/context')).toBe('sessions');
  });

  it('maps secondary route families and leaves preferences unselected', () => {
    expect(navigationPageForPath('/schedules')).toBe('schedules');
    expect(navigationPageForPath('/results')).toBe('results');
    expect(navigationPageForPath('/stores/shared/item-1')).toBe('stores');
    expect(navigationPageForPath('/approvals')).toBe('approvals');
    expect(navigationPageForPath('/settings')).toBeUndefined();
  });
});

describe('Application sidebar sizing', () => {
  it('keeps the default width within the supported range', () => {
    expect(DEFAULT_SIDEBAR_WIDTH).toBeGreaterThan(MIN_SIDEBAR_WIDTH);
    expect(DEFAULT_SIDEBAR_WIDTH).toBeLessThan(MAX_SIDEBAR_WIDTH);
  });

  it('rounds widths and clamps drag values to the supported range', () => {
    expect(clampSidebarWidth(253.6)).toBe(254);
    expect(clampSidebarWidth(20)).toBe(MIN_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(900)).toBe(MAX_SIDEBAR_WIDTH);
  });

  it('recognizes the platform sidebar shortcut without matching plain typing', () => {
    expect(isSidebarToggleShortcut({ key: 'b', metaKey: true, ctrlKey: false, altKey: false })).toBe(true);
    expect(isSidebarToggleShortcut({ key: 'B', metaKey: false, ctrlKey: true, altKey: false })).toBe(true);
    expect(isSidebarToggleShortcut({ key: 'b', metaKey: false, ctrlKey: false, altKey: false })).toBe(false);
    expect(isSidebarToggleShortcut({ key: 'b', metaKey: true, ctrlKey: false, altKey: true })).toBe(false);
  });
});

describe('Application sidebar shortcuts', () => {
  it('maps the modifier number keys to the same order the Mac Go menu binds', () => {
    expect(NAVIGATION_ORDER).toEqual(['home', 'agents', 'sessions', 'schedules', 'stores', 'approvals']);
    expect(navigationPageForShortcut({ key: '1', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe('home');
    expect(navigationPageForShortcut({ key: '6', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false })).toBe('approvals');
  });

  it('ignores plain digits, decorated chords, and out-of-range numbers', () => {
    expect(navigationPageForShortcut({ key: '1', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBeUndefined();
    expect(navigationPageForShortcut({ key: '1', metaKey: true, ctrlKey: false, altKey: true, shiftKey: false })).toBeUndefined();
    expect(navigationPageForShortcut({ key: '9', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBeUndefined();
    expect(navigationPageForShortcut({ key: 'b', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBeUndefined();
  });
});

describe('Application sidebar session snapshot', () => {
  const row = (id: string, status: string, updatedAt: number, mock?: boolean): SessionRow => ({
    sessionId: id,
    project: 'demo',
    agent: { id: `agent-${id}`, name: `Agent ${id}` },
    status,
    trigger: 'manual',
    createdAt: updatedAt,
    updatedAt,
    ...(mock ? { mock: true } : {}),
  });

  it('counts in-flight runs and floats them above finished ones', () => {
    const snapshot = shellSessionsFromRows([
      row('a', 'completed', 500),
      row('b', 'running', 100),
      row('c', 'resuming', 200),
    ]);
    expect(snapshot.running).toBe(2);
    expect(snapshot.recent.map((session) => session.sessionId)).toEqual(['c', 'b', 'a']);
  });

  it('excludes mock runs and keeps the list short', () => {
    const snapshot = shellSessionsFromRows([
      row('mock', 'running', 900, true),
      ...Array.from({ length: 8 }, (_, index) => row(`s${index}`, 'completed', index)),
    ]);
    expect(snapshot.running).toBe(0);
    expect(snapshot.recent).toHaveLength(5);
    expect(snapshot.recent.some((session) => session.sessionId === 'mock')).toBe(false);
  });
});

describe('Session list item', () => {
  const base: SessionRow = {
    sessionId: '01SESSION0000000000000000',
    project: 'demo',
    agent: { id: 'agents/inbox-triage', name: 'inbox-triage' },
    status: 'completed',
    trigger: 'scheduled',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const render = (row: SessionRow, query = '') => renderToString(
    <SessionListItem row={row} selected={false} query={query} href="/sessions/x?project=demo" now={row.createdAt + 360_000} />
  );

  it('stacks the agent name over one line of what the run produced', () => {
    const html = render({ ...base, finalResponse: '## Inbox triage\n\nArchived 61. Two need a reply from you today.' });

    expect(html).toContain('class="it-agent"');
    expect(html).toContain('inbox-triage');
    // The heading is skipped: the first line worth reading is the sentence.
    expect(html).toContain('Archived 61. Two need a reply from you today.');
    expect(html).not.toContain('##');
  });

  it('shows a live working line with active time instead of an output line', () => {
    const html = render({ ...base, status: 'running', timing: {
      activeMs: 60_000, calculatedAt: base.createdAt + 60_000, running: true,
    } });

    expect(html).toContain('status-pill tone-running');
    expect(html).toContain('it-line live');
    expect(html).toContain('Working · 6m active');
    expect(html).toContain('now');
  });

  it('does not infer active time from the creation timestamp when timing is unavailable', () => {
    const html = render({ ...base, status: 'running' });
    expect(html).toContain('>Working<');
    expect(html).not.toContain('6m');
  });

  it('puts the failure on the line in mono red, not a generic status word', () => {
    const html = render({ ...base, status: 'error', errorCode: 'TOOL_ERROR', errorMessage: 'github 401' });

    expect(html).toContain('status-pill tone-failed');
    expect(html).toContain('it-line err');
    expect(html).toContain('TOOL_ERROR · github 401');
  });

  it('marks the search hit inside the output line', () => {
    const html = render({ ...base, finalResponse: 'One refund request needs you.' }, 'refund');

    expect(html).toContain('<mark>refund</mark>');
  });

  it('says so rather than leaving the line blank when a run produced nothing', () => {
    const html = render(base);

    expect(html).toContain('No final output.');
  });

  it('labels an idle completion explicitly', () => {
    const html = render({ ...base, outcome: 'idle', finalResponse: '💤 Idle: No messages waiting' });

    expect(html).toContain('status-pill tone-neutral');
    expect(html).toContain('Idle</span>');
    expect(html).toContain('💤 Idle: No messages waiting');
  });

  it('labels agent creation and revision sessions beside their names', () => {
    const createHtml = render({
      ...base,
      purpose: {
        kind: 'changeset',
        mode: 'create',
        href: '/projects/demo/changesets/01CREATE',
      },
    });
    const reviseHtml = render({
      ...base,
      purpose: {
        kind: 'changeset',
        mode: 'revise',
        targetAgentName: 'Inbox triage',
        href: '/projects/demo/changesets/01REVISE',
      },
    });

    expect(createHtml).toContain('<span class="chip internal">create agent</span>');
    expect(reviseHtml).toContain('<span class="chip internal">revise agent</span>');
    expect(render(base)).not.toContain('class="chip internal"');
  });
});

describe('Session list helpers', () => {
  it('maps both internal revision formats onto their public labels', () => {
    expect(sessionPurposeLabel({
      purpose: {
        kind: 'changeset',
        mode: 'create',
        href: '/projects/demo/changesets/01CREATE',
      },
    })).toBe('create agent');
    expect(sessionPurposeLabel({
      purpose: {
        kind: 'changeset',
        mode: 'revise',
        href: '/projects/demo/changesets/01REVISE',
      },
    })).toBe('revise agent');
    expect(sessionPurposeLabel({
      purpose: {
        kind: 'agent-revision',
        targetAgentName: 'Inbox triage',
      },
    })).toBe('revise agent');
    expect(sessionPurposeLabel({})).toBeUndefined();
  });

  it('only repeats loaded project agents by their daemon-stamped run path', () => {
    const ordinary: SessionRow = {
      sessionId: 'ordinary',
      project: 'demo',
      agent: {
        id: 'agents/inbox-triage',
        name: 'Inbox triage',
        filePath: '/project/agents/inbox-triage.agentuse',
        runPath: 'agents/inbox-triage.agentuse',
      },
      status: 'completed',
      trigger: 'manual',
      createdAt: 1,
      updatedAt: 2,
    };
    expect(sessionRepeatRunPath(ordinary)).toBe('agents/inbox-triage.agentuse');
    expect(sessionRepeatRunPath({
      ...ordinary,
      agent: {
        id: ordinary.agent.id,
        name: ordinary.agent.name,
      },
    })).toBeUndefined();
    expect(sessionRepeatRunPath({
      ...ordinary,
      purpose: {
        kind: 'changeset',
        mode: 'revise',
        targetAgentName: 'Inbox triage',
        href: '/projects/demo/changesets/01CHANGESET',
      },
    })).toBeUndefined();
  });

  it('maps every run state and successful outcome onto one of six dots', () => {
    expect(statusDot({ status: 'running' })).toBe('running');
    expect(statusDot({ status: 'suspended', subagentActive: true })).toBe('running');
    expect(statusDot({ status: 'suspended' })).toBe('waiting');
    expect(statusDot({ status: 'error' })).toBe('failed');
    expect(statusDot({ status: 'error', errorCode: 'TIMEOUT' })).toBe('failed');
    // Waiting on a person, not a crash: its own dot, and its own colour.
    expect(statusDot({ status: 'error', errorCode: 'INCOMPLETE', errorCause: 'waiting_on_human' })).toBe('incomplete');
    // Declared incomplete because something is broken: a failure.
    expect(statusDot({ status: 'error', errorCode: 'INCOMPLETE', errorCause: 'missing_tool' })).toBe('failed');
    expect(statusDot({ status: 'completed', outcome: 'idle' })).toBe('idle');
    expect(statusDot({ status: 'completed' })).toBe('done');
  });

  it('strips markdown down to the first line that carries meaning', () => {
    expect(outputPreview('# Title\n\n- **Shipped** the [thing](http://x)')).toBe('Shipped the thing');
    expect(outputPreview('```\n\n```\nDone.')).toBe('Done.');
    expect(outputPreview(undefined)).toBe('');
    // The status the row already shows is not repeated in its preview.
    expect(outputPreview('✅ Complete: ✅ Complete: Total is $38.30', 3)).toBe('Total is $38.30');
    expect(outputPreview('Completed the audit')).toBe('Completed the audit');
  });

  it('reads elapsed time in the largest unit that stays exact enough', () => {
    expect(formatElapsedShort(45_000)).toBe('45s');
    expect(formatElapsedShort(360_000)).toBe('6m');
    expect(formatElapsedShort(3_600_000)).toBe('1h');
    expect(formatElapsedShort(5_400_000)).toBe('1h 30m');
  });

  it('keeps the seconds a reader is watching tick, and the stopwatch shape', () => {
    expect(formatElapsedWithSeconds(3_000)).toBe('3s');
    expect(formatElapsedWithSeconds(303_000)).toBe('5m 3s');
    expect(formatElapsedClock(303_000)).toBe('5:03');
    expect(formatElapsedClock(3_900_000)).toBe('1h 05m');
    expect(formatElapsedClock(-1)).toBe('0:00');
  });

  it('names the two days a reader thinks in, and dates the rest', () => {
    const now = new Date('2026-09-03T12:00:00').getTime();
    expect(dayLabel(new Date('2026-09-03T07:00:00').getTime(), now)).toBe('Today');
    expect(dayLabel(new Date('2026-09-02T22:00:00').getTime(), now)).toBe('Yesterday');
    expect(dayLabel(new Date('2026-09-01T22:00:00').getTime(), now)).not.toBe('Yesterday');
  });

  it('leaves text untouched when nothing is being searched for', () => {
    expect(renderToString(<span><Highlight text="plain text" query="" /></span>)).toBe('<span>plain text</span>');
    expect(renderToString(<span><Highlight text="a Refund here" query="refund" /></span>))
      .toBe('<span>a <mark>Refund</mark> here</span>');
  });
});

function renderEntry(entry: ApprovalLogEntry, overrides: Partial<Parameters<typeof LogEntry>[0]> = {}): string {
  return renderToString(
    <LogEntry
      entry={entry}
      expanded={false}
      showActions={false}
      actionsDisabled={false}
      projectId={undefined}
      sessionId="session-1"
      token={undefined}
      onToggle={noop}
      onAction={noop}
      {...overrides}
    />
  );
}

describe('LogEntry component', () => {
  it('groups the timestamp, status marker, and title into one row header', () => {
    const html = renderEntry({
      id: 'tool-row-header',
      type: 'tool',
      tool: 'tools__filesystem_read',
      title: 'tools__filesystem_read completed',
      status: 'completed',
      time: Date.now(),
    });
    const headerStart = html.indexOf('<button type="button"');
    const bodyStart = html.indexOf('<div class="log-main">');
    const header = html.slice(headerStart, bodyStart);

    expect(headerStart).toBeGreaterThanOrEqual(0);
    expect(bodyStart).toBeGreaterThan(headerStart);
    expect(header).toContain('class="log-time"');
    expect(header).toContain('class="log-marker"');
    expect(header).toContain('class="log-title"');
    expect(header).toContain('filesystem_read');
  });

  it('keeps nested Code Mode rows outside the parent expansion button', () => {
    const parent: ApprovalLogEntry = {
      id: 'code-parent', callId: 'code-parent', type: 'tool', tool: 'code_exec',
      title: 'Run program', status: 'completed', time: Date.now(),
    };
    const child: ApprovalLogEntry = {
      id: 'code-child', parentCallId: 'code-parent', type: 'tool', tool: 'store_list',
      title: 'Read store', status: 'completed', time: Date.now(),
    };
    const html = renderEntry(parent, { nestedCalls: [child], expanded: true });
    const parentButtonEnd = html.indexOf('</button>');
    const nestedListStart = html.indexOf('<ul role="list" class="log-nested-calls"');

    expect(html).toContain('class="log-head log-expand-toggle"');
    expect(html).toContain('aria-expanded="true"');
    expect(nestedListStart).toBeGreaterThan(parentButtonEnd);
    expect(html.slice(0, parentButtonEnd)).not.toContain('is-nested-tool');
  });

  it('renders a context compaction event with its summary, not expandable', () => {
    const html = renderEntry({
      id: 'log-c1',
      type: 'compaction',
      title: 'Context compacted',
      message: '66k → 8.2k tokens (−88%), at approval gate',
      time: Date.now(),
    });
    expect(html).toContain('Context compacted');
    expect(html).toContain('66k → 8.2k tokens');
    expect(html).toContain('data-log-type="compaction"');
    expect(html).toContain('⇲');
    // System event, not an expandable tool row.
    expect(html).not.toContain('expandable');
  });

  it('renders an operational log line with a level class, marker, and accessible name', () => {
    const html = renderEntry({
      id: 'log-op-1',
      type: 'log',
      level: 'warn',
      title: 'MCP server slow to respond',
      time: Date.now(),
    });
    expect(html).toContain('data-log-type="log"');
    expect(html).toContain('log-level-warn');
    expect(html).toContain('MCP server slow to respond');
    expect(html).toContain('▲'); // warn marker glyph
    expect(html).toContain('aria-label="warn log"'); // non-color cue for screen readers
    // A log line is not an expandable tool row.
    expect(html).not.toContain('expandable');
  });

  it('nests tool warnings under the tool row with a collapsed-visible badge', () => {
    const html = renderEntry(
      { id: 'tool-1', type: 'tool', tool: 'tools__bash', callId: 'call-abc', title: 'tools__bash completed', status: 'completed', time: Date.now() },
      {
        warnings: [
          { id: 'warn-1', type: 'log', level: 'warn', toolId: 'call-abc', title: 'tools__bash: window.MAX_ITEMS = 5; failed - // Extract posts from LinkedIn feed', time: Date.now() },
        ],
      }
    );
    // Badge advertises the nested warning even while the row is collapsed.
    expect(html).toContain('log-warn-badge');
    expect(html).toContain('⚠ 1');
    // The warning text is rendered inside the (collapsible) content, not as a sibling row.
    expect(html).toContain('log-warnings');
    expect(html).toContain('window.MAX_ITEMS = 5; failed');
  });

  it('renders no warning badge when a tool row has no warnings', () => {
    const html = renderEntry(
      { id: 'tool-2', type: 'tool', tool: 'tools__bash', callId: 'call-xyz', title: 'tools__bash completed', status: 'completed', time: Date.now() },
    );
    expect(html).not.toContain('log-warn-badge');
    expect(html).not.toContain('log-warnings');
  });

  it('renders a multi-line log with the first line as title and the rest as body', () => {
    const html = renderEntry({
      id: 'log-op-2',
      type: 'log',
      level: 'error',
      title: 'connection refused',
      message: 'at connect (net.js:1)\nat onError (mcp.ts:9)',
      time: Date.now(),
    });
    expect(html).toContain('log-level-error');
    expect(html).toContain('connection refused');
    expect(html).toContain('at onError (mcp.ts:9)');
    expect(html).toContain('✗'); // error marker glyph
  });

  it('renders tool input/output details', () => {
    const html = renderEntry({
      id: 'log-1',
      type: 'tool',
      tool: 'web_search',
      title: 'web_search',
      status: 'completed',
      time: Date.now(),
      details: { input: 'the input', output: 'the output' },
    });
    expect(html).toContain('Input');
    expect(html).toContain('the input');
    expect(html).toContain('Output');
    expect(html).toContain('expandable');
    expect(html).not.toContain(' expanded');
  });

  it('renders the model-step input, output, and cached usage in an expanded tool row', () => {
    const html = renderEntry({
      id: 'log-token-usage',
      type: 'tool',
      tool: 'tools__web_search',
      title: 'tools__web_search completed',
      status: 'completed',
      time: Date.now(),
      details: {
        input: 'the input',
        output: 'the output',
        tokenUsage: {
          input: 1_200,
          output: 90,
          cachedInput: 800,
          sharedCalls: 2,
        },
      },
    }, { expanded: true });

    expect(html).toContain('expanded');
    expect(html).toContain('tool-token-usage');
    expect(html).toContain('Model token usage');
    expect(html).toContain('>input<');
    expect(html).toContain('>400<');
    expect(html).toContain('>output<');
    expect(html).toContain('>90<');
    expect(html).toContain('>cached input<');
    expect(html).toContain('>800<');
  });

  it('renders full tool output artifact links', () => {
    const html = renderEntry({
      id: 'log-1',
      type: 'tool',
      tool: 'tools__bash',
      title: 'tools__bash completed',
      status: 'completed',
      time: Date.now(),
      details: {
        output: 'truncated output',
        toolOutputArtifact: {
          path: 'session-1-agents-review/message-1/artifact/tool-output-tools__bash.txt',
          bytes: 2048,
        },
      },
    }, {
      token: 'tok-1',
    });
    expect(html).toContain('Full output');
    expect(html).toContain('/sessions/session-1/tool-artifacts/session-1-agents-review/message-1/artifact/tool-output-tools__bash.txt?token=tok-1');
    expect(html).toContain('2 KB');
  });

  it('auto-expands running tool entries', () => {
    const html = renderEntry({
      id: 'log-1',
      type: 'tool',
      title: 'web_search',
      status: 'running',
      details: { input: 'x' },
    });
    expect(html).toContain('expanded');
    expect(html).toContain('log-spinner');
  });

  it('renders the approval card with actions for the pending gate', () => {
    const html = renderEntry({
      id: 'log-2',
      type: 'approval',
      title: 'Approval requested',
      status: 'pending',
      details: {
        resumeToken: 'tok-1',
        prompt: 'Ship **it**?',
        draft: '# Title\n\n- a\n- b',
        risk: 'Sends an email',
      },
    }, { showActions: true });
    expect(html).toContain('approval-card');
    expect(html).toContain('approval-question');
    expect(html).toContain('<strong>it</strong>');
    expect(html).toContain('Risk / consequence');
    expect(html).toContain('Approve');
    expect(html).toContain('Reject');
    expect(html).toContain('Comment');
  });

  it('renders a thread as numbered posts instead of one joined body', () => {
    const html = renderEntry({
      id: 'log-thread',
      type: 'approval',
      title: 'Approval requested',
      status: 'pending',
      details: {
        resumeToken: 'tok-t',
        prompt: 'Approve scheduling this thread?',
        changes: [{
          label: 'Schedule X thread',
          content: 'uv run postiz_api.py post_thread_x cm71 "2026-09-09T16:00:00Z" \'[...]\'',
          displayContent: 'First post.\n\nSecond post.',
          displayParts: ['First post.', 'Second post.'],
        }],
      },
    }, { showActions: true });
    expect(html).toContain('approval-change-parts');
    expect(html).toContain('aria-label="2 posts in this thread"');
    expect(html).toContain('1/2');
    expect(html).toContain('2/2');
    expect(html).toContain('First post.');
    expect(html).toContain('Second post.');
  });

  it('renders approval media inline and detects legacy media URLs in commands', () => {
    const video = 'https://cdn.example.test/clip.mp4';
    const html = renderEntry({
      id: 'log-video',
      type: 'approval',
      title: 'Approval requested',
      status: 'pending',
      details: {
        resumeToken: 'tok-video',
        prompt: 'Approve scheduling this video?',
        changes: [{
          label: 'Schedule video',
          content: `post-video "${video}"`,
          displayContent: 'Video caption',
          mediaUrls: [video],
        }],
      },
    }, { showActions: true });
    expect(html.match(/<video /g)).toHaveLength(1);
    expect(html).toContain('approval-change-media');
    expect(html).toContain('Review video');
    expect(html).toContain('Open media');
  });

  it('renders the complete long generic approval request and integrity digests', () => {
    const longSuffix = `prefix-${'x'.repeat(20_000)}-security-relevant-suffix`;
    const html = renderEntry({
      id: 'generic-approval',
      type: 'tool',
      tool: 'publish',
      title: 'Approval required for publish',
      status: 'pending',
      details: {
        resumeToken: 'generic-token',
        prompt: 'Approve execution of publish?',
        toolApproval: {
          approvalId: 'approval-publish',
          toolName: 'publish',
          canonicalInput: '{\n  "__type": "Map",\n  "entries": []\n}',
          canonicalInputDigest: 'a'.repeat(64),
          signedRawInput: JSON.stringify({ title: longSuffix }, null, 2),
          signedRawInputDigest: 'b'.repeat(64),
        },
      },
    }, { showActions: true });

    expect(html).toContain('Canonical execution input');
    expect(html).toContain('Signed raw request');
    expect(html).toContain('security-relevant-suffix');
    expect(html).not.toContain('[truncated for display]');
    expect(html).toContain(`SHA-256 ${'a'.repeat(64)}`);
    expect(html).toContain(`SHA-256 ${'b'.repeat(64)}`);
    expect(html).toContain('<button title="Approve (⌘⏎)" class="primary">Approve');
    expect(html).toContain('<button title="Reject (Esc)" class="danger">Reject');
    expect(html).not.toContain('<button>Comment');
  });

  it('renders option-scoped business content with its command de-emphasized in the selectable option', () => {
    const html = renderEntry({
      id: 'log-structured',
      type: 'approval',
      title: 'Approval requested',
      status: 'pending',
      details: {
        resumeToken: 'tok-2',
        prompt: 'Post this comment?',
        reference: {
          label: 'Replying to',
          author: 'Alexandra Griffon',
          url: 'https://linkedin.com/feed/update/x',
          excerpt: 'The economy did not contract, it reorganized.',
        },
        changes: [
          {
            label: 'Post reply A',
            content: 'birdc reply 1 "Context cost is only half the problem."',
            displayContent: 'Context cost is only half the problem.',
            optionId: 'a',
          },
          {
            label: 'Post reply B',
            content: 'birdc reply 1 "The electricity comparison is the right one."',
            displayContent: 'The electricity comparison is the right one.',
            optionId: 'b',
          },
          { content: 'Like the post' },
        ],
        options: [
          { id: 'a', label: 'Candidate A', description: 'Precise correction' },
          { id: 'b', label: 'Candidate B', description: 'Grounded example' },
        ],
        draft: 'Why this post: rationale lives here',
        context: 'background detail',
      },
    }, { showActions: true });

    expect(html).toContain('On approval');
    expect(html).toContain('approval-change');
    expect(html).toContain('approval-option-action');
    expect(html).toContain('approval-command-detail');
    expect(html).toContain('approval-command-content');
    expect(html).toContain('The electricity comparison is the right one.');
    expect(html).toContain('birdc reply 1 &quot;The electricity comparison is the right one.&quot;');
    expect(html).toContain('Action 1');
    expect(html).toContain('Replying to');
    expect(html).toContain('Alexandra Griffon');
    expect(html).toContain('approval-reference-quote');
    // The option cards carry every candidate, so the prose draft folds away
    // instead of making the reviewer read each one twice.
    expect(html).not.toContain('approval-primary');
    expect(html).toContain('<summary>Draft notes</summary>');
    // Context also starts collapsed so the change boxes stay the focal point.
    expect(html).not.toContain('approval-context-open');
    // A character count says nothing about whether a reply is any good, and it
    // competed with the content for the reviewer's attention. Copy stays.
    expect(html).not.toContain('chars');
    expect(html).toContain('approval-copy');
  });

  const pickGate = (): ApprovalLogEntry => ({
    id: 'log-pick',
    type: 'approval',
    title: 'Approval requested',
    status: 'pending',
    details: {
      resumeToken: 'tok-pick',
      prompt: 'Which reply?',
      summary: 'All three agree with the author and differ only in the turn they take.',
      options: [
        { id: 'a', label: 'Candidate A', description: 'Diagnostic' },
        { id: 'b', label: 'Candidate B', description: 'Prescriptive' },
      ],
      changes: [
        { content: 'birdc reply 1 "A"', displayContent: 'A text', optionId: 'a' },
        { content: 'birdc reply 1 "B"', displayContent: 'B text', optionId: 'b' },
      ],
    },
  });

  it('withholds approve on a pick gate until the reviewer actually picks', () => {
    // No option carries `recommended` and nothing is selected: the agent handed
    // the call to the reviewer, so approve has nothing to commit to.
    const html = renderEntry(pickGate(), { showActions: true, onSelectChoice: noop });

    expect(html).toContain('log-actions-awaiting-pick');
    expect(html).toContain('Pick an option above to approve');
    expect(html).toContain('<button disabled title="Pick one of the options above first"');
    // Reject and comment are still valid answers to "which of these?".
    expect(html).toContain('<button title="Reject (Esc)" class="danger">Reject');
    expect(html).toContain('<button title="Comment (c)">Comment');
    // Nothing is emphasized, so the card never implies a pick that was not made.
    expect(html).toContain('approval-option interactive');
    expect(html).not.toContain('approval-option interactive selected');
    // And the button must not name a candidate it is not committing to.
    expect(html).not.toContain('approve-choice-label');
  });

  it('enables approve and names the pick once a candidate is selected', () => {
    const html = renderEntry(pickGate(), { showActions: true, selectedChoice: 'b', onSelectChoice: noop });

    expect(html).not.toContain('log-actions-awaiting-pick');
    expect(html).not.toContain('Pick one of the options above first');
    expect(html).toContain('<button title="Approve (⌘⏎)" class="primary">Approve<span class="approve-choice-label">');
    expect(html).toContain('Candidate B');
    expect(html).toContain('approval-option interactive selected');
  });

  it('turns an exhausted fresh review into a feedback-only gate', () => {
    const html = renderEntry({
      id: 'log-review-escalation',
      type: 'approval',
      title: 'Approval requested',
      status: 'pending',
      details: {
        resumeToken: 'tok-review-escalation',
        prompt: 'Automated review needs your revision guidance',
        draft: 'The current blocked draft',
        reviewEscalation: {
          kind: 'fresh-review-exhausted',
          critique: 'The claim needs a source tied to this exact example.',
          attempts: 2,
          maxAttempts: 2,
        },
      },
    }, { showActions: true });

    expect(html).toContain('Revision needs your input');
    expect(html).toContain('The claim needs a source tied to this exact example.');
    expect(html).toContain('Approval is unavailable until a revision passes review.');
    expect(html).toContain('<button title="Guide revision (c)">Guide revision</button>');
    expect(html).toContain('<button title="Stop (Esc)" class="danger">Stop</button>');
    expect(html).not.toContain('>Approve</button>');
  });

  it('collapses the summary on a pick gate but leaves it open on a plain gate', () => {
    // The per-option descriptions already carry what separates the alternatives,
    // so the summary starts collapsed there.
    const pick = renderEntry(pickGate(), { showActions: true });
    expect(pick).toContain('<summary>Why this request</summary>');
    expect(pick).toContain('approval-summary-collapsed');

    // On a plain yes/no gate nothing else explains the ask, so it stays open.
    const plain = renderEntry({
      id: 'log-plain',
      type: 'approval',
      title: 'Approval requested',
      status: 'pending',
      details: {
        resumeToken: 'tok-plain',
        prompt: 'Send this?',
        summary: 'Third follow-up, shortened after the reviewer trimmed the last one.',
        changes: [{ content: 'birdc reply 1 "ok"', displayContent: 'ok' }],
      },
    }, { showActions: true });
    expect(plain).not.toContain('approval-summary-collapsed');
    expect(plain).toContain('approval-section-title">Why this request');
  });

  const explainedGate = (details: Partial<NonNullable<ApprovalLogEntry['details']>>): ApprovalLogEntry => ({
    id: 'log-explained', type: 'approval', title: 'Approval requested', status: 'pending',
    details: {
      resumeToken: 'tok-explained',
      prompt: 'Is the blog post "How to Nap" ready?',
      onApprove: 'It goes to page layout. Nothing is public yet.',
      checkFirst: 'The 20-minute advice.',
      ...details,
    },
  });
  const order = (html: string, ...marks: string[]) => {
    const at = marks.map((mark) => html.indexOf(mark));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  };

  it('says what each answer does, then what to check, then offers the work, with notes folded', () => {
    const html = renderEntry(explainedGate({
      artifactPaths: ['content/drafts/nap/index.md'],
      artifactTitle: 'Read the full article',
      blocks: [{ type: 'facts', items: [{ label: 'Length', value: '2,000 words' }] }],
      summary: 'Second version.',
      context: 'Keyword notes.',
    }), { showActions: true });
    order(html, 'How to Nap', 'If you approve', 'If you ask for changes', 'The agent redoes it and asks you again.',
      'If you reject', 'The agent stops. None of this happens.', 'Check first', 'Read the full article', '2,000 words',
      '<summary>Why this request</summary>', '<summary>Source context</summary>');
    expect(html).not.toContain('approval-context-open');
    expect(html).toContain('title="content/drafts/nap/index.md"');
  });

  it('keeps the risk and the exact command on an explained gate', () => {
    const html = renderEntry(explainedGate({
      onReject: 'We do not reply.',
      risk: 'Cannot be unsent.',
      changes: [{ label: 'Reply on X', content: 'birdc reply 1 "ok"', displayContent: 'ok' }],
    }), { showActions: true });
    order(html, 'If you approve', 'Risk / consequence', 'Cannot be unsent.', 'We do not reply.', 'On approval', 'birdc reply 1');
    expect(html).not.toContain('None of this happens');
  });

  it('promises nothing on a gate whose agent did not say what a yes does', () => {
    const html = renderEntry({
      id: 'log-old', type: 'approval', title: 'Approval requested', status: 'pending',
      details: { resumeToken: 'tok-old', prompt: 'Ship it?', draft: 'The note', context: 'Background' },
    }, { showActions: true });
    expect(html).not.toContain('If you approve');
    expect(html).not.toContain('If you reject');
    expect(html).toContain('approval-context-open');
  });

  it('does not say what approving does while a strict review blocks approval', () => {
    const html = renderEntry(explainedGate({
      risk: 'Cannot be unsent.',
      reviewEscalation: { kind: 'fresh-review-exhausted', critique: 'Needs a source.', attempts: 2, maxAttempts: 2 },
    }), { showActions: true });
    expect(html).not.toContain('If you approve');
    expect(html).toContain('Cannot be unsent.');
  });

  it('keeps hosted artifacts visible alongside legacy draft notes and actions', () => {
    const url = 'https://cdn.example.test/review.mp4';
    const html = renderEntry({
      id: 'hosted-artifact', type: 'approval', title: 'Approval requested', status: 'pending',
      details: {
        prompt: 'Approve this deliverable?',
        artifactUrl: url,
        draft: 'Optional legacy notes',
        changes: [{ label: 'Finalize', content: 'Finalize the reviewed deliverable.' }],
      },
    }, { showActions: true });
    expect(html).toContain(`href="${url}"`);
    expect(html).toContain(`<video`);
    expect(html.indexOf('approval-section approval-artifact')).toBeLessThan(html.indexOf('<summary>Draft</summary>'));
    expect(html).toContain('>Open artifact</a>');
  });

  it('keeps hosted document links visible without requiring media support', () => {
    const html = renderEntry({
      id: 'hosted-doc', type: 'approval', title: 'Approval requested', status: 'pending',
      details: { artifactUrl: 'https://docs.example.test/proposal', summary: 'Background only' },
    }, { showActions: true });
    expect(html).toContain('href="https://docs.example.test/proposal"');
    expect(html).toContain('>Open artifact</a>');
    expect(html).toContain('Why this request');
    expect(html).not.toContain('approval-section-title">Review');
  });

  it('renders inline artifact previews for image, html, and pdf artifacts', () => {
    const html = renderEntry({
      id: 'log-artifacts',
      type: 'approval',
      title: 'Approval requested',
      status: 'pending',
      details: {
        resumeToken: 'tok-3',
        prompt: 'Approve?',
        artifactPaths: ['shots/screen.png', 'reports/report.html', 'notes/notes.txt'],
      },
    }, { showActions: true });

    expect(html).toContain('artifact-preview-img');
    expect(html).toContain('artifact-preview-frame');
    expect(html).toContain('sandbox');
    // Non-previewable files keep only the open tile.
    expect(html).toContain('notes.txt');
  });

  it('renders delegated document snapshots as open tiles without broken image previews', () => {
    const paths = ['draft/index.md', 'draft/meta.yaml', 'draft/research-brief.yaml', 'notes.txt', 'data.json'];
    const html = renderEntry({
      id: 'log-delegated-documents',
      type: 'approval',
      title: 'Subagent approval requested',
      status: 'pending',
      details: {
        resumeToken: 'tok-documents',
        artifactSnapshots: paths.map((path, i) => ({ path, hash: `snapshot${i}`, ext: `.${path.split('.').pop()}` })),
      },
    }, { showActions: true });

    expect(html.match(/class="artifact-open is-[a-z]+"/g)).toHaveLength(paths.length);
    for (const [i, path] of paths.entries()) {
      expect(html).toContain(`/artifacts/${path}?snap=snapshot${i}`);
    }
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('<video');
    expect(html).not.toContain('<audio');
  });

  it('uses the matching preview for each delegated media snapshot', () => {
    const paths = ['screen.png', 'report.html', 'report.pdf', 'clip.mp4', 'voice.mp3'];
    const html = renderEntry({
      id: 'log-delegated-media',
      type: 'approval',
      title: 'Subagent approval requested',
      status: 'pending',
      details: {
        artifactSnapshots: paths.map((path, i) => ({ path, hash: `snapshot${i}`, ext: `.${path.split('.').pop()}` })),
      },
    });

    expect(html.match(/class="artifact-open is-[a-z]+"/g)).toHaveLength(paths.length);
    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html.match(/<iframe /g)).toHaveLength(2);
    expect(html.match(/<video /g)).toHaveLength(1);
    expect(html.match(/<audio /g)).toHaveLength(1);
    expect(html).toContain('sandbox="allow-scripts"');
    for (const [i, path] of paths.entries()) {
      expect(html).toContain(`/artifacts/${path}?snap=snapshot${i}`);
    }
  });

  it('renders resolved approval details after the resume token is removed', () => {
    const html = renderEntry({
      id: 'log-approved',
      type: 'tool',
      tool: 'await_human',
      title: 'Approved',
      status: 'completed',
      details: {
        prompt: 'Approve posting this?',
        draft: 'The approved draft',
        risk: 'External action',
        decisionStatus: 'approved',
      },
    });

    expect(html).toContain('approval-card');
    expect(html).toContain('Approve posting this?');
    expect(html).toContain('The approved draft');
    expect(html).toContain('External action');
    expect(html).toContain('Decision');
    expect(html).toContain('approved');
    // A decided gate folds to its verdict line; the card is still rendered
    // (searchable, expandable) but closed by default.
    expect(html).toContain('expandable');
    expect(html).toContain('log-gate-summary');
  });

  it('escapes hostile log content', () => {
    const html = renderEntry({
      id: 'log-3',
      type: 'text',
      title: '<script>alert(1)</script>',
      status: 'completed',
      message: '<img src=x onerror=alert(1)>',
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x');
  });

  it('wraps assistant content in block containers', () => {
    const html = renderEntry({
      id: 'log-4',
      type: 'text',
      title: 'Assistant response',
      status: 'completed',
      message: '# Summary\n\nDone.',
    });
    expect(html).toContain('<div class="log-main">');
    expect(html).toContain('<div class="log-content">');
    expect(html).toContain('<div class="content-render">');
    expect(html).toContain('<div class="content-markdown">');
  });

  const bashCall = (status: string, details: NonNullable<ApprovalLogEntry['details']>): ApprovalLogEntry => ({
    id: 'tool-live',
    type: 'tool',
    tool: 'tools__bash',
    title: `tools__bash ${status}`,
    status,
    details,
  });

  it('opens a running tool row by default and closes it once it completes', () => {
    const running = renderEntry(bashCall('running', { input: '{ "command": "pnpm run deploy" }' }), { expanded: undefined });
    const completed = renderEntry(bashCall('completed', { input: '{ "command": "pnpm run deploy" }', output: 'done' }), { expanded: undefined });

    expect(running).toContain('aria-expanded="true"');
    // Untouched rows tidy themselves up rather than leaving a finished
    // command's output wedged open in the stream.
    expect(completed).toContain('aria-expanded="false"');
  });

  it('lets the reviewer override the default in both directions', () => {
    const collapsedWhileRunning = renderEntry(bashCall('running', { input: '{}' }), { expanded: false });
    const expandedAfterFinish = renderEntry(bashCall('completed', { input: '{}', output: 'done' }), { expanded: true });

    expect(collapsedWhileRunning).toContain('aria-expanded="false"');
    expect(expandedAfterFinish).toContain('aria-expanded="true"');
  });

  it('renders a live output tail for a running tool call', () => {
    const html = renderEntry(
      bashCall('running', { input: '{}', liveOutput: '[12/60] compiling module-12.ts\n' }),
      { expanded: undefined }
    );

    expect(html).toContain('log-detail-live');
    expect(html).toContain('class="live-tag"');
    expect(html).toContain('<pre class="live-output"');
    expect(html).toContain('[12/60] compiling module-12.ts');
  });
});

describe('StoreTable component', () => {
  interface Row { name: string; updated: number; }
  const columns: Array<StoreTableColumn<Row>> = [
    { key: 'name', label: 'Name', sortValue: (r) => r.name, render: (r) => r.name },
    { key: 'updated', label: 'Updated', type: 'number', sortValue: (r) => r.updated, render: (r) => String(r.updated) },
  ];
  const rows: Row[] = [
    { name: 'alpha', updated: 1 },
    { name: 'beta', updated: 3 },
    { name: 'gamma', updated: 2 },
  ];

  it('sorts by the default key descending and sets aria-sort', () => {
    const html = renderToString(
      <StoreTable columns={columns} rows={rows} defaultSortKey="updated" defaultSortDirection="desc" rowKey={(r) => r.name} />
    );
    expect(html).toContain('aria-sort="descending"');
    const order = ['beta', 'gamma', 'alpha'];
    let cursor = -1;
    for (const name of order) {
      const index = html.indexOf(`>${name}</td>`);
      expect(index).toBeGreaterThan(cursor);
      cursor = index;
    }
  });
});

describe('ChangeBox component', () => {
  it('asks what should change by default', () => {
    const html = renderToString(<ChangeBox id="box" onSend={noop} />);
    expect(html).toContain('placeholder="What should change?"');
    expect(html).toContain('aria-label="Send"');
  });
  it('takes a placeholder for a run that already acted', () => {
    const html = renderToString(<ChangeBox id="box" placeholder="What should change next time?" onSend={noop} />);
    expect(html).toContain('What should change next time?');
  });
  it('offers Claude only when the Mac app can open it', () => {
    expect(renderToString(<ChangeBox id="box" onSend={noop} />)).not.toContain('Talk it over with Claude');
    const html = renderToString(<ChangeBox id="box" onSend={noop} onOpenChat={async () => undefined} />);
    expect(html).toContain('Talk it over with Claude');
    expect(html).not.toContain('role="alert"');
  });
});

describe('EveryTimePrompt component', () => {
  const save = async () => undefined;
  it('asks first, and saves nothing until the rule is shown', () => {
    const html = renderToString(<EveryTimePrompt change="Shorter subject lines" agentName="weekly-digest" onSave={save} onDismiss={noop} />);
    expect(html).toContain('Keep this change every time?');
    expect(html).toContain('Just this one');
    expect(html).toContain('Every time');
    expect(html).not.toContain('Save to agent');
  });
  it('shows the rule to save when the work already went out', () => {
    const html = renderToString(<EveryTimePrompt forNextRun change="Shorter subject lines" agentName="weekly-digest" onSave={save} onDismiss={noop} />);
    expect(html).toContain('This already went out, so it will not be sent again.');
    expect(html).toContain('Shorter subject lines');
    expect(html).toContain('Save to agent');
  });
});

describe('DecisionDialog component', () => {
  it('renders comment mode as a required feedback action', () => {
    const html = renderToString(<DecisionDialog open mode="comment" onSubmit={noop} onClose={noop} />);
    expect(html).toContain('Comment');
    expect(html).toContain('explain your decision');
    expect(html).toContain('Send comment');
    expect(html).not.toContain('Learn from this comment');
  });

  it('renders the manual learning affordance when allowed', () => {
    const html = renderToString(<DecisionDialog open mode="comment" allowRemember onSubmit={noop} onClose={noop} />);
    expect(html).toContain('Learn from this comment');
  });

  it('renders reject mode with optional reason copy', () => {
    const html = renderToString(<DecisionDialog open mode="reject" onSubmit={noop} onClose={noop} />);
    expect(html).toContain('Reject this request?');
    expect(html).toContain('configured rejected-state updates');
    expect(html).toContain('optional: which part is wrong is enough');
    expect(html).toContain('>Reject</button>');
    expect(html).not.toContain('Learn from this comment');
  });

  it('reframes strict review actions as revision guidance or stopping', () => {
    const comment = renderToString(<DecisionDialog open mode="comment" revisionGuidance onSubmit={noop} onClose={noop} />);
    const reject = renderToString(<DecisionDialog open mode="reject" revisionGuidance onSubmit={noop} onClose={noop} />);

    expect(comment).toContain('Guide revision');
    expect(comment).toContain('Your earlier feedback is preserved.');
    expect(comment).toContain('>Revise again</button>');
    expect(reject).toContain('Stop this action?');
    expect(reject).toContain('>Stop action</button>');
  });
});

describe('SessionDetail header', () => {
  it('uses one-click parent resume for a recoverable delegated failure', () => {
    expect(sessionResumeMode({
      ended: true,
      live: false,
      cascadeRetryable: true,
      hasAgentFile: true,
      fatal: false,
      revision: false,
    })).toBe('cascade');
  });

  it('names the page mode from one place: gate, then ended, then working', () => {
    const base = { gate: false, ended: false, working: false, failed: false, hasResult: false };
    expect(sessionPageMode({ ...base, gate: true, ended: true })).toBe('decision');
    expect(sessionPageMode({ ...base, ended: true, failed: true, hasResult: true })).toBe('error');
    expect(sessionPageMode({ ...base, ended: true, hasResult: true })).toBe('result');
    expect(sessionPageMode({ ...base, ended: true })).toBe('idle');
    expect(sessionPageMode({ ...base, working: true })).toBe('working');
    // Parked at a gate that is not actionable here (expired, stranded, a
    // child's parent gate): live, but not working, so not "Working".
    expect(sessionPageMode(base)).toBe('idle');
  });

  it('labels the card by mode, with the view-only overlay only while parked at the parent gate', () => {
    const base: Parameters<typeof nowCardLabel>[0] = { mode: 'result', viewOnly: false, suspended: false, ended: true, preparing: false, escalation: false };
    const cases: Array<[Partial<typeof base>, string]> = [
      [{ mode: 'decision', ended: false }, 'Decision needed'],
      [{ mode: 'decision', ended: false, escalation: true }, 'Revision needs your input'],
      [{ mode: 'working', ended: false }, 'Working'],
      [{ mode: 'working', ended: false, preparing: true }, 'Preparing'],
      [{ mode: 'error' }, 'Needs attention'],
      [{ mode: 'result' }, 'Result'],
      [{ mode: 'result', viewOnly: true }, 'Result'],
      [{ mode: 'idle' }, 'Ended'],
      [{ mode: 'idle', ended: false }, 'Paused'],
      [{ mode: 'idle', ended: false, viewOnly: true, suspended: true }, "Paused for the parent's decision"],
      [{ mode: 'decision', ended: false, viewOnly: true, suspended: true }, "Paused for the parent's decision"],
    ];
    for (const [overrides, label] of cases) {
      expect(nowCardLabel({ ...base, ...overrides })).toBe(label);
    }
  });

  it('says the status in one plain word, with a tone for the dot', () => {
    const base = { status: 'completed', mode: 'result' as const, expired: false, stranded: false, suspended: false, ended: true };
    expect(sessionStatusWord(base)).toEqual({ word: 'Done', tone: 'ok' });
    expect(sessionStatusWord({ ...base, status: 'timeout', mode: 'error' })).toEqual({ word: 'Timed out', tone: 'bad' });
    expect(sessionStatusWord({ ...base, status: 'incomplete', mode: 'error' })).toEqual({ word: 'Incomplete', tone: 'bad' });
    expect(sessionStatusWord({ ...base, status: 'waiting', mode: 'decision', ended: false })).toEqual({ word: 'Waiting on you', tone: 'wait' });
    expect(sessionStatusWord({ ...base, status: 'waiting', mode: 'decision', ended: false, expired: true })).toEqual({ word: 'Expired', tone: 'wait' });
    expect(sessionStatusWord({ ...base, status: 'running', mode: 'working', ended: false })).toEqual({ word: 'Working', tone: 'busy' });
    expect(sessionStatusWord({ ...base, status: 'suspended', mode: 'idle', ended: false, suspended: true })).toEqual({ word: 'Paused', tone: 'wait' });
    expect(sessionStatusWord({ ...base, status: 'error', mode: 'error', stranded: true })).toEqual({ word: 'Stuck', tone: 'bad' });
  });

  it('leads a failure with the error sentence, not the wrapper the header already says', () => {
    expect(sessionFailureHeadline({
      errorCode: 'TIMEOUT',
      errorMessage: 'stream aborted - execution timeout or manual cancellation',
      fallback: 'Session finished with an error: TIMEOUT: stream aborted',
    })).toBe('Stream aborted - execution timeout or manual cancellation');
    expect(sessionFailureHeadline({ fallback: 'Session finished with an error.' }))
      .toBe('Session finished with an error.');
    // Capitalizing an identifier renames the thing that broke.
    expect(sessionFailureHeadline({
      errorMessage: 'tools__fetch failed twice in a row: upstream returned 502 Bad Gateway.',
      fallback: 'x',
    })).toBe('tools__fetch failed twice in a row: upstream returned 502 Bad Gateway.');
  });

  it('collapses a trailing run of same-failure rows into one Session failed row', () => {
    const entries: ApprovalLogEntry[] = [
      { id: 'step', type: 'tool', tool: 'code_exec', status: 'completed', title: 'Read brand files', time: 1 },
      { id: 'sub', type: 'tool', tool: 'subagent__research', status: 'error', title: 'subagent', time: 2,
        subagentSession: { sessionId: 'c1', agent: { id: 'research', name: 'Research' }, status: 'error', displayStatus: 'error', trigger: 'subagent', createdAt: 2, updatedAt: 3, command: '', errorMessage: 'Stream aborted - execution timeout or manual cancellation' } as ApprovalLogEntry['subagentSession'] },
      { id: 'sub-log', type: 'log', level: 'error', title: '[SubAgent] Research failed: Stream aborted - execution timeout or manual cancellation', time: 4 },
      { id: 'warn', type: 'log', level: 'warn', title: '⚠️  Stream aborted - likely due to timeout or cancellation (17 steps completed)', time: 5 },
      { id: 'marker', type: 'session', status: 'error', title: 'Session failed', time: 6 },
      { id: 'run-error', type: 'error', status: 'error', title: 'Run error (TIMEOUT)', message: 'Stream aborted — execution timeout or manual cancellation', time: 6 },
    ];
    const folded = collapseTrailingRunErrors(entries);
    expect(folded.map((e) => e.id)).toEqual(['step', 'sub', 'run-error']);
    expect(folded[2].title).toBe('Session failed');
    // The delegated row keeps its own status; the stored log is untouched.
    expect(entries).toHaveLength(6);
    expect(entries[5].title).toBe('Run error (TIMEOUT)');
  });

  it('leaves a lone trailing error and unrelated failures alone', () => {
    const one: ApprovalLogEntry[] = [
      { id: 'a', type: 'tool', status: 'completed', title: 'step', time: 1 },
      { id: 'b', type: 'error', status: 'error', title: 'Run error', message: 'Disk full', time: 2 },
    ];
    expect(collapseTrailingRunErrors(one).map((e) => e.id)).toEqual(['a', 'b']);
    const distinct: ApprovalLogEntry[] = [
      { id: 'a', type: 'error', status: 'error', title: 'First', message: 'Rate limited by the provider', time: 1 },
      { id: 'b', type: 'error', status: 'error', title: 'Second', message: 'Disk full while writing the report', time: 2 },
    ];
    expect(collapseTrailingRunErrors(distinct).map((e) => e.id)).toEqual(['a', 'b']);
  });


  it('shows active delegated work instead of a stale nested running tool', () => {
    const staleNested: ApprovalLogEntry = {
      id: 'nested-store-get', type: 'tool', tool: 'store_get', status: 'running',
      title: 'Read old parent state', parentCallId: 'code-exec-1', time: 10,
    };
    const activeSubagent: ApprovalLogEntry = {
      id: 'engage-reply', type: 'tool', tool: 'subagent__engage_reply', status: 'pending',
      title: 'Delegate reply revision', time: 20,
      subagentSession: {
        sessionId: 'child-1',
        agent: { id: 'engage-reply', name: 'Engage Reply' },
        status: 'running',
        displayStatus: 'revising',
        trigger: 'manual',
        createdAt: 20,
        updatedAt: 30,
        command: '',
        activity: { tool: 'report_incomplete', steps: 23, startedAt: 29, running: true },
      },
    };

    expect(workingSessionEntry([staleNested, activeSubagent])).toBe(activeSubagent);
    expect(workingSessionEntry([staleNested])).toBeUndefined();

    const topLevel: ApprovalLogEntry = {
      id: 'bash', type: 'tool', tool: 'bash', status: 'running', title: 'Run tests', time: 40,
    };
    expect(workingSessionEntry([staleNested, topLevel])).toBe(topLevel);
  });

  it('shows the delegated incomplete outcome instead of an earlier tool error', () => {
    const incidentalError: ApprovalLogEntry = {
      id: 'prepare-context', type: 'tool', tool: 'code_exec', status: 'error',
      title: 'Prepare reply delegation context', time: 10,
    };
    const incompleteMeasure: ApprovalLogEntry = {
      id: 'measure', type: 'tool', tool: 'subagent__measure', status: 'completed',
      title: 'Measure reply outcomes', time: 20,
      subagentSession: {
        sessionId: 'child-measure',
        agent: { id: 'measure', name: 'Measure' },
        status: 'completed',
        displayStatus: 'completed',
        trigger: 'manual',
        createdAt: 20,
        updatedAt: 30,
        command: '',
        report: { status: 'incomplete', headline: 'One outcome could not be measured.' },
      },
    };
    const rejectedReply: ApprovalLogEntry = {
      id: 'engage-reply', type: 'tool', tool: 'subagent__engage_reply', status: 'completed',
      title: 'Delegate reply', time: 40,
      subagentSession: {
        sessionId: 'child-reply',
        agent: { id: 'engage-reply', name: 'Engage Reply' },
        status: 'completed',
        displayStatus: 'completed',
        trigger: 'manual',
        createdAt: 40,
        updatedAt: 50,
        command: '',
        report: { status: 'incomplete', headline: 'Reply rejected by automated review.' },
      },
    };

    expect(failedSessionEntry([incidentalError, incompleteMeasure, rejectedReply])).toBe(rejectedReply);

    const nestedFailure: ApprovalLogEntry = {
      id: 'nested-store', type: 'tool', tool: 'store_get', status: 'error',
      title: 'Read nested state', parentCallId: 'code-exec', time: 60,
    };
    expect(failedSessionEntry([nestedFailure])).toBeUndefined();
    expect(failedSessionEntry([incidentalError])).toBe(incidentalError);

    const laterDirectFailure: ApprovalLogEntry = {
      id: 'publish', type: 'tool', tool: 'publish', status: 'failed',
      title: 'Publish approved reply', time: 70,
    };
    expect(failedSessionEntry([rejectedReply, laterDirectFailure])).toBe(laterDirectFailure);
  });

  it('offers a fresh run, not a resume, when the run failed before it started', () => {
    expect(sessionResumeMode({
      ended: true, live: false, hasAgentFile: true, fatal: false, revision: false, neverStarted: true,
    })).toBeNull();
    const controls = sessionRunControls({
      ended: true, live: false, atGate: false, hasAgentFile: true, revision: false,
      reopenable: false, resume: null, stoppable: false, dismissable: true, runAgain: true,
      busy: { reopen: false, resume: false, stop: false, runAgain: false },
    });
    expect(controls.map((c) => `${c.id}:${c.placement}`)).toEqual(['revise:menu', 'run-again:bar', 'discard:bar']);
    expect(controls.find((c) => c.id === 'run-again')?.label).toBe('Run again');
  });

  it('lists run controls once, in order, with the ending control pinned to the bar', () => {
    const base = {
      ended: false, live: true, atGate: false, hasAgentFile: true, revision: false,
      reopenable: false, resume: null, stoppable: true, dismissable: false,
      busy: { reopen: false, resume: false, stop: false },
    };
    expect(sessionRunControls(base).map((c) => `${c.id}:${c.placement}`)).toEqual(['stop:bar']);
    // Parked at a gate: stop stays in the bar and revise appears in the menu.
    expect(sessionRunControls({ ...base, atGate: true }).map((c) => `${c.id}:${c.placement}`))
      .toEqual(['revise:menu', 'stop:bar']);
    // Ended with an error or incomplete result: recovery sits immediately left
    // of discard, while the less frequent actions stay in the menu.
    expect(sessionRunControls({
      ...base, ended: true, live: false, stoppable: false, dismissable: true, reopenable: true, resume: 'continue',
    }).map((c) => `${c.id}:${c.placement}`)).toEqual(['retry:menu', 'revise:menu', 'resume:bar', 'discard:bar']);
    // Completed runs can still take a follow-up, but have no discard action to
    // pair it with, so Resume remains in the overflow menu.
    expect(sessionRunControls({
      ...base, ended: true, live: false, stoppable: false, resume: 'continue',
    }).map((c) => `${c.id}:${c.placement}`)).toEqual(['revise:menu', 'resume:menu']);
    // A busy control stays listed, disabled, instead of vanishing mid-click.
    const stopping = sessionRunControls({ ...base, busy: { reopen: false, resume: false, stop: true } });
    expect(stopping).toHaveLength(1);
    expect(stopping[0]?.busy).toBe(true);
    expect(stopping[0]?.label).toBe('Stopping…');
    // A revision session or a run without an agent file never offers revise.
    expect(sessionRunControls({ ...base, ended: true, live: false, stoppable: false, revision: true }).map((c) => c.id)).toEqual([]);
    expect(sessionRunControls({ ...base, ended: true, live: false, stoppable: false, hasAgentFile: false }).map((c) => c.id)).toEqual([]);
  });

  it('does not repeat the Result card error in the bottom action notice', () => {
    const terminalError = 'Session finished with an error: delegated sub-agent ended.';

    expect(shouldShowResultNotice({ text: terminalError, error: true }, true, terminalError)).toBe(false);
    expect(shouldShowResultNotice({ text: 'Resume request failed.', error: true }, true, terminalError)).toBe(true);
    expect(shouldShowResultNotice({ text: terminalError, error: true }, false, terminalError)).toBe(true);
    expect(shouldShowResultNotice({ text: '', error: false }, true, terminalError)).toBe(false);
  });

  it('renders the session id itself as a clipboard action', () => {
    const html = renderToString(<SessionIdCopy sessionId="01COPYSESSION00000000000000" />);

    expect(html).toContain('class="session-id-copy"');
    expect(html).toContain('aria-label="Copy session ID 01COPYSESSION00000000000000"');
    expect(html).toContain('<code>01COPYSESSION00000000000000</code>');
    expect(html).toContain('aria-live="polite"');
  });

  it('does not keep approval controls actionable once a decision is resuming', () => {
    const header = {
      sessionId: 'session-1',
      sessionStatus: 'suspended',
      agent: { id: 'agent-1', name: 'Agent' },
      currentResumeToken: 'tok-1',
    };

    expect(hasActionableApproval('waiting', header)).toBe(true);
    expect(hasActionableApproval('resuming', header)).toBe(false);
    expect(hasActionableApproval('continuing', header)).toBe(false);
    expect(hasActionableApproval('completed', { ...header, sessionStatus: 'completed' })).toBe(false);

    // The local pending flag is intentionally cached between stream frames.
    // It must not keep the old gate busy after submitDecision has already
    // moved the authoritative page status to resuming.
    expect(isActionableApproval({ pending: true, status: 'waiting', header, expired: false })).toBe(true);
    expect(isActionableApproval({ pending: true, status: 'resuming', header, expired: false })).toBe(false);
    expect(isActionableApproval({ pending: true, status: 'running', header, expired: false })).toBe(false);
    expect(isActionableApproval({ pending: true, status: 'waiting', header, expired: true })).toBe(false);
  });

  it('recognizes asynchronous decision failures that must release the busy row', () => {
    expect(isBackgroundSessionActionFailure("Couldn't send your comment on this request: resume failed; the gate is still open, try again.")).toBe(true);
    expect(isBackgroundSessionActionFailure("Couldn't approve this request: resume failed; the gate is still open, try again.")).toBe(true);
    expect(isBackgroundSessionActionFailure("Couldn't reject this request: resume failed; the gate is still open, try again.")).toBe(true);
    expect(isBackgroundSessionActionFailure("Couldn't continue this session: resume failed")).toBe(true);
    expect(isBackgroundSessionActionFailure('Session finished with an error.')).toBe(false);
  });

  it('clears a prior terminal error once a resumed session is executing', () => {
    const timeout = {
      text: 'Session finished with an error: TIMEOUT: Agent execution timed out after 600s',
      error: true,
    };
    const runningHeader = {
      sessionId: 'session-1',
      sessionStatus: 'running',
      agent: { id: 'agent-1', name: 'Agent' },
    };

    expect(reconcileSessionNotice(timeout, 'running', runningHeader)).toEqual({ text: '', error: false });
    // During the resume handoff, durable storage can still carry the old error.
    // The projected `continuing` status is the current page state.
    expect(reconcileSessionNotice(timeout, 'continuing', {
      ...runningHeader,
      sessionStatus: 'error',
      errorCode: 'TIMEOUT',
      errorMessage: 'Agent execution timed out after 600s',
    })).toEqual({ text: '', error: false });
    expect(displaySessionStatus('continuing', {
      ...runningHeader,
      sessionStatus: 'error',
      errorCode: 'TIMEOUT',
    })).toBe('continuing');
    expect(displaySessionStatus('error', {
      ...runningHeader,
      sessionStatus: 'error',
      errorCode: 'TIMEOUT',
    })).toBe('timeout');
  });

  it('keeps useful resume feedback and still surfaces a new terminal failure', () => {
    const header = {
      sessionId: 'session-1',
      sessionStatus: 'error',
      agent: { id: 'agent-1', name: 'Agent' },
      errorCode: 'TIMEOUT',
      errorMessage: 'Agent execution timed out after 600s',
    };
    const accepted = { text: '✓ follow-up recorded — agentuse is continuing the session.', error: false };

    expect(reconcileSessionNotice(accepted, 'continuing', header)).toBeUndefined();
    expect(reconcileSessionNotice(accepted, 'error', header)).toEqual({
      text: 'Session finished with an error: TIMEOUT: Agent execution timed out after 600s',
      error: true,
    });
  });

  it('groups tool calls by tool, busiest first, tallying failures', () => {
    const logs = [
      { id: '1', type: 'tool', tool: 'tools__bash', title: 'run', status: 'completed' },
      { id: '2', type: 'text', title: 'thinking' },
      { id: '3', type: 'tool', tool: 'store_list', title: 'list', status: 'completed' },
      { id: '4', type: 'tool', tool: 'tools__bash', title: 'run', status: 'error' },
      { id: '5', type: 'tool', tool: 'tools__bash', title: 'run', status: 'failed' },
      { id: '6', type: 'log', title: 'Calling model' },
      { id: '7', type: 'tool', tool: 'store_list', title: 'list', status: 'completed' },
      { id: '8', type: 'tool', tool: 'subagent__research', title: 'delegate', status: 'completed' },
    ];

    expect(aggregateToolStats(logs)).toEqual([
      { tool: 'tools__bash', label: 'bash', count: 3, failed: 2 },
      { tool: 'store_list', label: 'store_list', count: 2, failed: 0 },
      { tool: 'subagent__research', label: 'subagent · research', count: 1, failed: 0 },
    ]);
  });

  it('breaks a tie between equally busy tools on label, not insertion order', () => {
    const logs = [
      { id: '1', type: 'tool', tool: 'zeta', title: 'z', status: 'completed' },
      { id: '2', type: 'tool', tool: 'alpha', title: 'a', status: 'completed' },
    ];

    expect(aggregateToolStats(logs).map((s) => s.label)).toEqual(['alpha', 'zeta']);
  });

  it('shows token usage before a session completes', () => {
    const tokenUsage = { input: 1200, cachedInput: 900, output: 80 };
    expect(headerTokenUsage({
      sessionStatus: 'suspended',
      tokenUsage,
    })).toBe(tokenUsage);
  });

  it('leads with % context left and a blended spend, cached shown as a bonus', () => {
    const items = tokenUsageMetaItems({
      input: 3_115_688,
      cachedInput: 2_629_120,
      output: 5_996,
      context: {
        activeTokens: 75_992,
        contextLimit: 922_000,
        usagePercentage: 8.241,
        compacted: false,
        compactions: 0,
        updatedAt: 1,
      },
    });

    expect(items).toMatchObject([
      { label: 'context used', value: '91.8% left', title: '75,992 / 922,000' },
      { label: 'input', value: '486,568' },
      { label: 'output', value: '5,996' },
      { label: 'cached', value: '+2,629,120' },
    ]);
  });

  it('omits the cached bonus when nothing was cached', () => {
    const items = tokenUsageMetaItems({
      input: 143_366,
      cachedInput: 0,
      output: 211,
    });

    expect(items).toMatchObject([
      { label: 'input', value: '143,366' },
      { label: 'output', value: '211' },
    ]);
  });

  it('does not present absent provider usage as zero tokens', () => {
    const items = tokenUsageMetaItems({
      input: 0,
      cachedInput: 0,
      output: 0,
      context: {
        activeTokens: 3_596,
        contextLimit: 922_000,
        usagePercentage: 0.3900216919739696,
        compacted: false,
        compactions: 0,
        updatedAt: 1,
      },
    });

    expect(items).toMatchObject([
      { label: 'context used', value: '99.6% left', title: '3,596 / 922,000' },
      { label: 'provider usage', value: 'not reported yet' },
    ]);
  });
});

describe('content-html', () => {
  it('escapes html in all paths', () => {
    expect(escapeHtml('<b>&"\'')).toBe('&lt;b&gt;&amp;&quot;&#39;');
    expect(renderLogContentValue('<script>x</script>')).not.toContain('<script>');
    expect(renderMarkdownBlock('# Hi <script>x</script>')).not.toContain('<script>x');
  });

  it('renders markdown structure', () => {
    const html = renderMarkdownBlock('# Title\n\n- one\n- two\n\n```js\ncode()\n```');
    expect(html).toContain('<h2>Title</h2>');
    expect(html).toContain('<ul><li>one</li><li>two</li></ul>');
    expect(html).toContain('data-language="js"');
    expect(html).toContain('code()');
  });

  it('renders parenthesized numbered lists in approval bodies and auto-detected logs', () => {
    const source = '1) **Agents** build software\n\n2) Humans retain authority';
    for (const html of [renderMarkdownBlock(source), renderLogContentValue(source)]) {
      expect(html).toContain('<ol><li><strong>Agents</strong> build software</li><li>Humans retain authority</li></ol>');
    }
    expect(renderMarkdownBlock('Version 1) stays prose')).toContain('<p>Version 1) stays prose</p>');
  });

  it('renders nested lists with real nesting', () => {
    const html = renderMarkdownBlock([
      '- Scope:',
      '  - Only handled ticket `#301088`',
      '  - Did not fetch mailbox',
      '- What changed:',
      '  - Reply states:',
      '    - no completed cancellation found',
      '    - refund actions were completed',
      '- Next:',
    ].join('\n'));
    expect(html).toContain('<li>Scope:<ul><li>Only handled ticket <code>#301088</code></li><li>Did not fetch mailbox</li></ul></li>');
    expect(html).toContain('<li>Reply states:<ul><li>no completed cancellation found</li><li>refund actions were completed</li></ul></li>');
    expect(html).toContain('<li>Next:</li></ul>');
    // Top level + Scope + What changed + Reply states; deep dedent adds no stray list.
    expect(html.match(/<ul>/g)?.length).toBe(4);
  });

  it('renders ordered lists nested under unordered items', () => {
    const html = renderMarkdownBlock([
      '- Steps:',
      '  1. first',
      '  2. second',
      '- Done',
    ].join('\n'));
    expect(html).toContain('<li>Steps:<ol><li>first</li><li>second</li></ol></li>');
    expect(html).toContain('<li>Done</li></ul>');
  });

  it('renders common assistant markdown beyond flat lists', () => {
    const html = renderMarkdownBlock([
      'Result',
      '------',
      '',
      '| Area | Status |',
      '| --- | --- |',
      '| UI | **fixed** |',
      '',
      '---',
      '',
      'Tail',
    ].join('\n'));
    expect(html).toContain('<h3>Result</h3>');
    expect(html).toContain('<div class="content-table-scroll" tabindex="0" role="group" aria-label="Table"><table>');
    expect(html).toContain('</table></div>');
    expect(html).toContain('<th>Area</th>');
    expect(html).toContain('<td><strong>fixed</strong></td>');
    expect(html).toContain('<hr>');
  });

  it('renders single-asterisk emphasis without touching inline code', () => {
    const html = renderMarkdownBlock([
      ':money_with_wings: *LifeHack Paid New Customers, last 7 days*: 1 new paid customer',
      '',
      '*Window:* 2026-06-10T16:08:27Z to 2026-06-17T16:08:27Z',
      '*Confidence:* high 1, medium 0, low 0',
      '',
      '- **Stripe unavailable:** `STRIPE_SECRET_KEY` not found in any skill `.env` file',
    ].join('\n'));
    expect(html).toContain('<em>LifeHack Paid New Customers, last 7 days</em>');
    expect(html).toContain('<em>Window:</em>');
    expect(html).toContain('<em>Confidence:</em>');
    expect(html).toContain('<strong>Stripe unavailable:</strong>');
    expect(html).toContain('<code>STRIPE_SECRET_KEY</code>');
    expect(html).toContain('<code>.env</code>');
  });

  it('draws a diff fence as coloured rows and an edited line as one row with its changed words', () => {
    const html = renderMarkdownBlock([
      '```diff',
      '--- current/kb.md',
      '+++ candidate/kb.md',
      '@@ -3,3 +3,4 @@',
      ' # Refunds',
      '-Updated 2026-11-01. Open for 14 days after <b>purchase</b>.',
      '+Updated 2026-12-13. Open for 30 days after <b>purchase</b>.',
      '+Ask what they see first.',
      '```',
    ].join('\n'));
    expect(html).not.toContain('content-code');
    expect(html).toContain('<div class="cd-file">current/kb.md → candidate/kb.md</div>');
    expect(html).toContain('<div class="cd-hunk">Line 3</div>');
    expect(html).toContain('<div class="cd-row is-same"><span class="cd-sign"> </span><span class="cd-text"># Refunds</span></div>');
    expect(html).toContain('<div class="cd-row is-edit"><span class="cd-sign">±</span><span class="cd-text">Updated 2026-<del>11-01</del><ins>12-13</ins>. Open for <del>14</del><ins>30</ins> days after &lt;b&gt;purchase&lt;/b&gt;.</span></div>');
    expect(html).toContain('<div class="cd-row is-add"><span class="cd-sign">+</span><span class="cd-text">Ask what they see first.</span></div>');
    expect(html).not.toContain('is-remove');
  });

  it('keeps a replaced line as a removed and an added row, and a diff fence with no changes as plain code', () => {
    const replaced = renderMarkdownBlock('```diff\n-The quick brown fox.\n+Refunds take five days.\n```');
    expect(replaced).toContain('is-remove');
    expect(replaced).toContain('is-add');
    expect(replaced).not.toMatch(/<del>|<ins>|is-edit/);
    expect(renderMarkdownBlock('```diff\njust some notes\n```')).toContain('<pre class="content-code" data-language="diff">');
  });

  it('renders agentuse:chart fences as inline SVG charts', () => {
    const block = [
      'Here is the funnel:',
      '',
      '```agentuse:chart',
      JSON.stringify({
        type: 'bar',
        title: 'Signups by day',
        categories: ['Mon', 'Tue'],
        series: [{ name: 'Trials', values: [12, 18] }, { name: 'Paid', values: [3, 5] }],
        unit: '',
      }),
      '```',
    ].join('\n');
    const html = renderMarkdownBlock(block);
    expect(html).toContain('<figure class="au-chart" data-chart-type="bar">');
    expect(html).toContain('Signups by day');
    expect(html).toContain('au-chart-legend');
    expect(html).toContain('--series-color: var(--chart-2)');
    expect(html).toContain('<title>Tue · Paid: 5</title>');
    expect(html).toContain('au-chart-data');
    expect(html).not.toContain('content-code');
  });

  it('renders line charts with per-point markers and end labels', () => {
    const html = renderMarkdownBlock([
      '```agentuse:chart',
      JSON.stringify({
        type: 'line',
        title: 'Latency',
        unit: 'ms',
        categories: ['a', 'b', 'c'],
        series: [{ name: 'p50', values: [10, 12, 11] }, { name: 'p95', values: [40, 55, 43] }],
      }),
      '```',
    ].join('\n'));
    expect(html).toContain('data-chart-type="line"');
    expect(html).toContain('au-chart-line');
    expect(html).toContain('<title>b · p95: 55ms</title>');
    expect(html).toContain('au-chart-series-label');
  });

  it('renders LLM near-miss payloads: data alias for values, missing title', () => {
    // Verbatim shape from session 01KXF536PEBAP40M9Z1E67NBV7, where sonnet
    // guessed the chart.js convention and the chart silently degraded.
    const html = renderMarkdownBlock([
      '```agentuse:chart',
      '{"type":"bar","categories":["Subscribed","Onboarded","Northstar","Active"],"series":[{"name":"Users","data":[2,2,1,1]}]}',
      '```',
    ].join('\n'));
    expect(html).toContain('<figure class="au-chart" data-chart-type="bar">');
    expect(html).toContain('<title>Northstar · Users: 1</title>');
    expect(html).not.toContain('au-chart-title');
    // No title, so the legend must carry the series identity even for one series.
    expect(html).toContain('au-chart-legend');
  });

  it('falls back to a code block for invalid chart payloads', () => {
    const invalid = [
      '```agentuse:chart',
      '{"type": "pie", "title": "Nope", "categories": ["a"], "series": [{"name": "x", "values": [1]}]}',
      '```',
    ].join('\n');
    const html = renderMarkdownBlock(invalid);
    expect(html).not.toContain('au-chart');
    expect(html).toContain('content-code');
    expect(html).toContain('data-language="agentuse:chart"');

    const malformed = renderMarkdownBlock('```agentuse:chart\nnot json\n```');
    expect(malformed).toContain('content-code');
    expect(malformed).toContain('not json');
  });

  it('escapes chart labels and rejects oversized specs', () => {
    const html = renderMarkdownBlock([
      '```agentuse:chart',
      JSON.stringify({
        type: 'bar',
        title: '<img src=x onerror=alert(1)>',
        categories: ['<b>day</b>'],
        series: [{ name: '<script>', values: [1] }],
      }),
      '```',
    ].join('\n'));
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script>');

    expect(parseChartSpec(JSON.stringify({
      type: 'bar',
      title: 'too many series',
      categories: ['a'],
      series: Array.from({ length: 7 }, (_, i) => ({ name: `s${i}`, values: [1] })),
    }))).toBeNull();
    expect(parseChartSpec(JSON.stringify({
      type: 'bar',
      title: 'length mismatch',
      categories: ['a', 'b'],
      series: [{ name: 's', values: [1] }],
    }))).toBeNull();
    expect(parseChartSpec(JSON.stringify({
      type: 'bar',
      title: 'non-finite',
      categories: ['a'],
      series: [{ name: 's', values: ['1'] }],
    }))).toBeNull();
  });

  it('renders smart JSON blocks for readable strings', () => {
    const html = renderLogContentValue(JSON.stringify({ note: 'line one\nline two', count: 2 }));
    expect(html).toContain('json-object-block');
    expect(html).toContain('json-field-key');
    expect(html).toContain('line one');
  });

  it('syntax-highlights compact JSON blocks', () => {
    const html = renderLogContentValue(JSON.stringify({ name: 'x', count: 2, done: true, gone: null }));
    expect(html).toContain('<span class="json-key">&quot;name&quot;</span>');
    expect(html).toContain('<span class="json-string">&quot;x&quot;</span>');
    expect(html).toContain('<span class="json-number">2</span>');
    expect(html).toContain('<span class="json-literal">true</span>');
    expect(html).toContain('<span class="json-literal">null</span>');
  });

  it('syntax-highlights fenced json code blocks only when they parse', () => {
    const valid = renderMarkdownBlock('```json\n{"a": 1}\n```');
    expect(valid).toContain('<span class="json-key">&quot;a&quot;</span>');
    expect(valid).toContain('<span class="json-number">1</span>');
    const invalid = renderMarkdownBlock('```json\n{a: 1,} // nope\n```');
    expect(invalid).not.toContain('json-key');
    const otherLang = renderMarkdownBlock('```js\nconst a = {"b": 1}\n```');
    expect(otherLang).not.toContain('json-key');
  });
});

describe('json-highlight', () => {
  it('classifies keys, strings, numbers, and literals separately', () => {
    const html = highlightJsonSource('{\n  "key": "true",\n  "n": -1.5e3,\n  "ok": false\n}');
    expect(html).toContain('<span class="json-key">&quot;key&quot;</span>:');
    expect(html).toContain('<span class="json-string">&quot;true&quot;</span>');
    expect(html).toContain('<span class="json-number">-1.5e3</span>');
    expect(html).toContain('<span class="json-literal">false</span>');
  });

  it('escapes html inside tokens and keeps escaped quotes in one string', () => {
    const html = highlightJsonSource(JSON.stringify({ '<b>': 'say \\"<i>hi</i>\\"' }, null, 2));
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('<i>');
    expect(html.match(/json-string/g)?.length).toBe(1);
  });
});

describe('format helpers', () => {
  it('latestReviewerComment finds the most recent decision comment', () => {
    const logs: ApprovalLogEntry[] = [
      { id: '1', type: 'approval', title: 'gate 1', details: { decisionComment: 'first', decisionReviewer: 'a' } },
      { id: '2', type: 'tool', title: 'tool' },
      { id: '3', type: 'approval', title: 'gate 2', details: { decisionComment: 'second', decisionReviewer: 'b' } },
    ];
    expect(latestReviewerComment(logs)).toEqual({ comment: 'second', reviewer: 'b' });
    expect(latestReviewerComment([])).toBeUndefined();
  });

  it('logEntrySignature changes when content changes', () => {
    const entry: ApprovalLogEntry = { id: '1', type: 'tool', title: 't', status: 'pending' };
    const same = logEntrySignature({ ...entry });
    expect(logEntrySignature(entry)).toBe(same);
    expect(logEntrySignature({ ...entry, status: 'completed' })).not.toBe(same);
    expect(logEntrySignature({ ...entry, details: { output: 'x' } })).not.toBe(same);
  });

  it('logEntrySignature distinguishes log entries by level', () => {
    const entry: ApprovalLogEntry = { id: '1', type: 'log', level: 'info', title: 'x' };
    expect(logEntrySignature(entry)).not.toBe(logEntrySignature({ ...entry, level: 'warn' }));
  });

  it('isDebugLog matches only debug-level log entries', () => {
    expect(isDebugLog({ id: '1', type: 'log', level: 'debug', title: 'x' })).toBe(true);
    expect(isDebugLog({ id: '2', type: 'log', level: 'info', title: 'x' })).toBe(false);
    expect(isDebugLog({ id: '3', type: 'tool', title: 'x' })).toBe(false);
  });
});

describe('Home activity feed labels', () => {
  const row = (overrides: Partial<SessionRow> = {}): SessionRow => ({
    sessionId: 'root-1',
    project: 'demo',
    agent: { id: 'agents/manager', name: 'Manager' },
    status: 'suspended',
    trigger: 'manual',
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  });
  const approvalRow = (sessionId: string, errorCode?: string) =>
    ({ sessionId, project: 'demo', ...(errorCode && { errorCode }) }) as ApprovalsListPayload['buckets']['pending'][number];
  const payload = (buckets: { pending?: string[]; expired?: string[]; orphaned?: string[] }): ApprovalsListPayload => ({
    success: true,
    multiProject: false,
    approvals: [],
    buckets: {
      pending: (buckets.pending ?? []).map((id) => approvalRow(id)),
      completed: [],
      expired: [
        ...(buckets.expired ?? []).map((id) => approvalRow(id)),
        // A stranded cascade ships in the same wire bucket as an expired gate.
        ...(buckets.orphaned ?? []).map((id) => approvalRow(id, 'CASCADE_ORPHANED')),
      ],
    },
    window: { days: 30 },
    errors: [],
  });

  it('labels a suspended session awaiting approval only while its gate is pending', () => {
    const gates = suspendedGateKinds(payload({ pending: ['root-1'] }));
    expect(labelFor(row(), false, gates)).toBe('awaiting approval');
  });

  it('labels a suspended root with a decided cascade gate as resuming, not awaiting approval', () => {
    // A manager parked on subagent_wait after its leaf gate was approved has no
    // pending approval: the leaf is running the work forward.
    const gates = suspendedGateKinds(payload({ pending: [] }));
    expect(labelFor(row(), false, gates)).toBe('resuming');
  });

  it('labels an expired gate distinctly', () => {
    const gates = suspendedGateKinds(payload({ expired: ['root-1'] }));
    expect(labelFor(row(), false, gates)).toBe('approval expired');
  });

  it('labels a manager stranded on an ended sub-agent as dead, not expired or resuming', () => {
    // The run can never be carried forward: the child it is parked on has ended.
    // "resuming" (the pre-fix label) read as progress and hid it indefinitely.
    const gates = suspendedGateKinds(payload({ orphaned: ['root-1'] }));
    expect(labelFor(row(), false, gates)).toBe('subagent ended');
  });

  it('keeps the awaiting-approval default until the approvals snapshot loads', () => {
    expect(labelFor(row(), false, suspendedGateKinds(null))).toBe('awaiting approval');
  });

  it('leaves non-suspended labels untouched', () => {
    const gates = suspendedGateKinds(payload({}));
    expect(labelFor(row({ status: 'running' }), true, gates)).toBe('started');
    expect(labelFor(row({ status: 'completed' }), false, gates)).toBe('completed');
  });
});

describe('approval queue reconciliation', () => {
  const row = (project: string, sessionId: string, resumeToken: string) => ({
    project,
    sessionId,
    resumeToken,
    agentId: 'agent-1',
    agentName: 'Agent',
    status: 'pending' as const,
    sessionStatus: 'suspended',
  });

  it('removes only the accepted gate from the shared pending snapshot', () => {
    const accepted = row('demo', 'session-1', 'token-1');
    const sameIdElsewhere = row('other', 'session-1', 'token-2');
    const unrelated = row('demo', 'session-2', 'token-3');
    const payload: ApprovalsListPayload = {
      success: true,
      multiProject: true,
      approvals: [accepted, sameIdElsewhere, unrelated],
      buckets: { pending: [accepted, sameIdElsewhere, unrelated], completed: [], expired: [] },
      window: { days: 30 },
      errors: [],
    };

    const next = withoutPendingApproval(payload, { project: 'demo', sessionId: 'session-1' });
    expect(next.buckets.pending.map((item) => `${item.project}:${item.sessionId}`)).toEqual([
      'other:session-1',
      'demo:session-2',
    ]);
    expect(next.approvals).toHaveLength(2);
  });

  it('removes a decided session from the detail-page next queue', () => {
    const queue = [
      { project: 'demo', sessionId: 'session-1', agentName: 'One' },
      { project: 'other', sessionId: 'session-1', agentName: 'Other one' },
      { project: 'demo', sessionId: 'session-2', agentName: 'Two' },
    ];
    expect(withoutQueuedApproval(queue, { project: 'demo', sessionId: 'session-1' })).toEqual([
      queue[1],
      queue[2],
    ]);
  });

  it('shares an optimistic failed-session dismissal across routes and scopes it by project', () => {
    const dismissed = withDismissedAttentionSession(new Set(), { project: 'demo', sessionId: 'session-1' });
    expect(isAttentionSessionDismissed(dismissed, { project: 'demo', sessionId: 'session-1' })).toBe(true);
    expect(isAttentionSessionDismissed(dismissed, { project: 'other', sessionId: 'session-1' })).toBe(false);
    expect(isAttentionSessionDismissed(dismissed, { project: 'demo', sessionId: 'session-2' })).toBe(false);
  });

  it('restores an optimistic dismissal after a failed request without touching another row', () => {
    let dismissed = withDismissedAttentionSession(new Set(), { project: 'demo', sessionId: 'session-1' });
    dismissed = withDismissedAttentionSession(dismissed, { project: 'other', sessionId: 'session-1' });
    dismissed = withoutDismissedAttentionSession(dismissed, { project: 'demo', sessionId: 'session-1' });
    expect(isAttentionSessionDismissed(dismissed, { project: 'demo', sessionId: 'session-1' })).toBe(false);
    expect(isAttentionSessionDismissed(dismissed, { project: 'other', sessionId: 'session-1' })).toBe(true);
  });
});

describe('AgentGraphView filtering', () => {
  const agent = (partial: Partial<AgentRow> & { path: string }): AgentRow => ({
    projectId: 'demo',
    runPath: partial.path,
    name: partial.path.split('/').pop()!.replace(/\.agentuse$/, ''),
    model: 'anthropic:claude-sonnet-4-0',
    ...partial,
  });
  const agents = [
    agent({ path: 'agents/news/manager.agentuse', subagents: ['agents/news/writer.agentuse'] }),
    agent({ path: 'agents/news/writer.agentuse' }),
    agent({ path: 'agents/ops/deploy.agentuse', subagents: ['agents/ops/verify.agentuse'] }),
    agent({ path: 'agents/ops/verify.agentuse' }),
    agent({ path: 'agents/solo.agentuse' }),
  ];

  it('renders every cluster and standalone card with no filter', () => {
    const html = renderToString(<AgentGraphView agents={agents} query="" />);
    expect(html).toContain('>manager<');
    expect(html).toContain('>deploy<');
    expect(html).toContain('>solo<');
  });

  it('hides clusters with no matching agent and keeps context inside matching ones', () => {
    const html = renderToString(<AgentGraphView agents={agents} query="writer" />);
    // The matching tile survives whole: its non-matching nodes stay (dimmed) so
    // the edges still read.
    expect(html).toContain('>manager<');
    expect(html).toContain('>writer<');
    expect(html).toContain('agent-graph-node entry dim');
    // The unrelated DAG and the unrelated standalone card are gone entirely.
    expect(html).not.toContain('>deploy<');
    expect(html).not.toContain('>verify<');
    expect(html).not.toContain('>solo<');
  });

  it('does not let a borrowed shared agent keep unrelated clusters on screen', () => {
    // `judge` is copied into both fleets; its description names news, which must
    // not drag the ops DAG along.
    const shared = [
      agent({ path: 'agents/news/manager.agentuse', subagents: ['agents/shared/judge.agentuse'] }),
      agent({ path: 'agents/ops/deploy.agentuse', subagents: ['agents/shared/judge.agentuse'] }),
      agent({ path: 'agents/shared/judge.agentuse', description: 'verifies news drafts' }),
    ];
    const html = renderToString(<AgentGraphView agents={shared} query="news" />);
    expect(html).toContain('>manager<');
    expect(html).not.toContain('>deploy<');
  });

  it('falls back to shared copies when nothing else matches, so the hit stays visible', () => {
    const shared = [
      agent({ path: 'agents/news/manager.agentuse', subagents: ['agents/shared/judge.agentuse'] }),
      agent({ path: 'agents/ops/deploy.agentuse', subagents: ['agents/shared/judge.agentuse'] }),
      agent({ path: 'agents/shared/judge.agentuse' }),
    ];
    const html = renderToString(<AgentGraphView agents={shared} query="judge" />);
    expect(html).toContain('>judge<');
  });

  it('keeps a standalone agent that matches on a field only the list views searched', () => {
    const rows = [agent({ path: 'agents/solo.agentuse', description: 'weekly newsletter digest' })];
    const html = renderToString(<AgentGraphView agents={rows} query="newsletter" />);
    expect(html).toContain('>solo<');
    expect(html).not.toContain('agent-graph-node static dim');
  });
});

describe('learnings panel status', () => {
  const rule = (over: Partial<SessionLearning>): SessionLearning => ({
    id: 'a', category: 'tip', title: 'T', instruction: 'Do the thing.',
    confidence: 1, source: 'manual', extractedAt: '2026-07-01', ...over,
  });

  it('tells a reviewer when a rule never reaches the agent', () => {
    expect(statusBadge(rule({ injected: false }))).toEqual({ label: 'never reaches the agent', kind: 'dormant' });
    expect(statusBadge(rule({ injected: true }))).toEqual({ label: 'applied', kind: 'applied' });
    expect(statusBadge(rule({ state: 'graduated', injected: false }))).toEqual({ label: 'in agent file', kind: 'graduated' });
    expect(statusBadge(rule({ state: 'retired', injected: false }))).toEqual({ label: 'retired', kind: 'retired' });
  });

  it('says nothing rather than guessing when the server sent no status', () => {
    // An older daemon omits `injected`; claiming "applied" there would be a lie.
    expect(statusBadge(rule({}))).toBeNull();
  });
});

describe('LearningsHeadline', () => {
  const summary = (over: Partial<LearningSummary> = {}): LearningSummary => ({
    cap: 10, active: 36, injected: 10, dormant: 26, graduated: 0, retired: 0, ...over,
  });
  const target = { project: 'demo', runPath: 'agents/writer.agentuse' };

  it('offers the fix in the same breath as the problem', () => {
    // The whole point of the change: the session panel used to state that 26
    // corrections were being ignored and then leave the user to go find the
    // button on another page.
    const html = renderToString(
      <LearningsHeadline summary={summary()} tidyTarget={target} runningTidy={null} />,
    );
    expect(html).toContain("26 of this agent's learnings never reach it");
    expect(html).toContain('Tidy up');
    expect(html).toContain('agents%2Fwriter.agentuse');
  });

  it('points at the pass already running instead of offering a second one', () => {
    const html = renderToString(
      <LearningsHeadline summary={summary()} tidyTarget={target} runningTidy={{ jobId: 'job-7' }} />,
    );
    expect(html).toContain('Tidying up…');
    expect(html).toContain('job-7');
    expect(html).not.toContain('>Tidy up<');
  });

  it('states the problem without a button when the server named no target', () => {
    // A session whose agent file is outside the served scope has no page to run
    // a tidy-up on; the count is still true and still worth saying.
    const html = renderToString(
      <LearningsHeadline summary={summary()} tidyTarget={null} runningTidy={null} />,
    );
    expect(html).toContain('never reach it');
    expect(html).not.toContain('Tidy up');
  });

  it('drops the warning entirely once every correction lands', () => {
    const html = renderToString(
      <LearningsHeadline
        summary={summary({ active: 8, injected: 8, dormant: 0, graduated: 2 })}
        tidyTarget={target}
        runningTidy={null}
      />,
    );
    expect(html).not.toContain('never reach');
    expect(html).not.toContain('Tidy up');
    expect(html).toContain('8 of 8 apply per run');
    expect(html).toContain('2 permanent in the agent file');
  });
});

describe('TidyResultView', () => {
  const result = (over: Partial<TidyResult> = {}): TidyResult => ({
    ran: true, activeBefore: 58, activeAfter: 10, cap: 10,
    changes: [{ kind: 'merge', titles: ['A', 'B'], why: 'same thing' }],
    merged: 1, rewritten: 0, retired: 12, graduated: ['Cite sources before publishing'],
    diffs: { learnings: '@@ -1 +1 @@\n-old\n+new', agentFile: '@@ -2 +2 @@\n+rule' },
    undoId: '2026-08-04', ...over,
  });

  it('names the rules that became permanent and shows both diffs with an undo', () => {
    const html = renderToString(<TidyResultView result={result()} onUndo={noop} undoing={false} />);
    expect(html).toContain('1 merged, 12 retired, 1 now permanent');
    expect(html).toContain('58 ');
    expect(html).toContain('Now permanent in the agent file');
    expect(html).toContain('Cite sources before publishing');
    expect(html).toContain('learnings file');
    expect(html).toContain('agent file');
    expect(html).toContain('Undo');
  });

  it('accounts for the corrections it left in force, one line each', () => {
    // "Still 40 over the cap, tidy up again" was the whole explanation a user
    // got after waiting a minute, and it read as a failure rather than as a
    // file whose remaining rules have earned their place.
    const html = renderToString(<TidyResultView onUndo={noop} undoing={false} result={result({
      activeAfter: 50,
      remaining: {
        active: 50,
        cap: 10,
        moreToDo: false,
        reasons: [
          { count: 38, because: 'say different things, so there is nothing left to merge them into' },
          { count: 12, because: 'you wrote by hand, and those are never retired for you' },
        ],
        graduationWait: 'None of these can move into the agent file yet. That takes 3 runs approved without a comment, and the closest of them has 0.',
      },
    })} />);
    expect(html).toContain('Still 40 over the cap');
    expect(html).toContain('as far as tidying up can take it');
    expect(html).toContain('38 say different things');
    expect(html).toContain('12 you wrote by hand');
    expect(html).toContain('the closest of them has 0');
  });

  it('says to press again only when pressing again would actually help', () => {
    const html = renderToString(<TidyResultView onUndo={noop} undoing={false} result={result({
      activeAfter: 50,
      remaining: { active: 50, cap: 10, moreToDo: true, reasons: [] },
    })} />);
    expect(html).toContain('tidy up again to keep going');
  });

  it('falls back to the old line for a result saved before the breakdown existed', () => {
    // The last tidy-up is replayed from a file on disk, which may predate this.
    const html = renderToString(<TidyResultView result={result({ activeAfter: 50 })} onUndo={noop} undoing={false} />);
    expect(html).toContain('Still 40 over the cap');
  });

  it('explains a skipped graduation instead of silently omitting it', () => {
    const html = renderToString(
      <TidyResultView result={result({ graduated: [], graduationSkipped: 'the agent file is not writable' })} onUndo={noop} undoing={false} />,
    );
    expect(html).toContain('not made permanent');
    expect(html).toContain('not writable');
  });

  it('drops the undo button once the change has been rolled back', () => {
    // Both files are already back to how they were; a second Undo would have
    // nothing to restore and the button would just fail.
    const html = renderToString(<TidyResultView result={result()} onUndo={noop} undoing={false} undone />);
    expect(html).toContain('Now permanent in the agent file');
    expect(html).not.toContain('>Undo<');
  });
});

describe('TidyProgressView', () => {
  it('counts the rules as they are written rather than showing a bare spinner', () => {
    // A pass takes minutes. "Please wait" for that long reads as a hang, and
    // writing is the long phase that can honestly count.
    const html = renderToString(<TidyProgressView phase="writing" step={3} total={11} elapsedMs={95_000} />);
    expect(html).toContain('Rewriting rule 4 of 11');
    expect(html).toContain('1m 35s');
    expect(html).toContain('aria-valuenow');
  });

  it('names the deciding phase, which has no inner milestones to count', () => {
    const html = renderToString(<TidyProgressView phase="deciding" step={0} total={1} elapsedMs={2_000} />);
    expect(html).toContain('Reading every learning');
    expect(html).not.toContain('of 0');
    expect(html).toContain('2s');
  });

  it('names the pass, so a second one does not read as the first one stalling', () => {
    // Every pass starts the bar over at the same label. Without the number that
    // looks like a hang rather than like progress.
    const html = renderToString(
      <TidyProgressView phase="deciding" step={0} total={2} round={3} maxRounds={5} elapsedMs={9_000} />,
    );
    expect(html).toContain('Pass 3 of up to 5');
  });

  it('says which files it is writing at the end', () => {
    const html = renderToString(<TidyProgressView phase="applying" step={11} total={11} elapsedMs={1_000} />);
    expect(html).toContain('learnings file and the agent file');
  });
});

describe('learningsTidyHref', () => {
  it('carries the agent by query, so a path with slashes stays unambiguous', () => {
    const href = learningsTidyHref('proj', 'agents/x/writer.agentuse', { start: true });
    expect(href).toBe('/learnings/tidy?project=proj&path=agents%2Fx%2Fwriter.agentuse&start=1');
  });

  it('addresses one finished run when given its job', () => {
    expect(learningsTidyHref('p', 'a.agentuse', { job: 'J1' })).toContain('job=J1');
  });
});

describe('session context fetch identity', () => {
  it('refetches the same session when its capability token changes', () => {
    expect(sessionContextFetchKey('session-1', 'project', 'expired'))
      .not.toBe(sessionContextFetchKey('session-1', 'project', 'valid'));
  });
});

describe('schedules page helpers', () => {
  it('formatUntil counts down in the unit that fits', () => {
    const now = Date.parse('2026-09-03T14:18:00Z');
    const at = (min: number) => now + min * 60_000;
    expect(formatUntil(at(0), now)).toBe('now');
    expect(formatUntil(at(12), now)).toBe('in 12m');
    expect(formatUntil(at(65), now)).toBe('in 1h 05m');
    expect(formatUntil(at(180), now)).toBe('in 3h');
    expect(formatUntil(at(3 * 24 * 60 + 18 * 60), now)).toBe('in 3d 18h');
    expect(formatUntil(now - 5000, now)).toBe('now');
  });

  it('scheduleRunFinder matches sessions to schedules by project and path suffix, longest path wins', () => {
    const schedule = (projectId: string, agentPath: string): SerializedSchedule => ({
      id: `${projectId}:${agentPath}`, projectId, agentPath, expression: '0 9 * * *', human: 'daily', timezone: 'UTC',
      enabled: true, jitterMs: 0, nextRun: null, upcoming: [], lastRun: null, createdAt: new Date(0).toISOString(),
    });
    const session = (id: string, project: string, filePath: string, createdAt: number) => ({
      sessionId: id, project, agent: { id, name: id, filePath }, status: 'completed', trigger: 'schedule' as const, createdAt, updatedAt: createdAt,
    });
    const schedules = [schedule('lab', 'a.agentuse'), schedule('lab', 'nested/a.agentuse'), schedule('ops', 'a.agentuse')];
    const runsFor = scheduleRunFinder(schedules, [
      session('s1', 'lab', '/repo/lab/a.agentuse', 10),
      session('s2', 'lab', '/repo/lab/nested/a.agentuse', 20),
      session('s3', 'lab', '/repo/lab/a.agentuse', 30),
      session('s4', 'ops', '/repo/ops/a.agentuse', 40),
      session('s5', 'lab', '/repo/lab/other.agentuse', 50),
    ] as never[]);
    expect(runsFor(schedules[0]!).map((s) => s.sessionId)).toEqual(['s3', 's1']);
    expect(runsFor(schedules[1]!).map((s) => s.sessionId)).toEqual(['s2']);
    expect(runsFor(schedules[2]!).map((s) => s.sessionId)).toEqual(['s4']);
  });
});

describe('judge verdict on an approval gate card', () => {
  const gate = (details: NonNullable<ApprovalLogEntry['details']>): ApprovalLogEntry => ({
    id: 'gate-1',
    type: 'tool',
    tool: 'await_human',
    title: 'Approval requested',
    status: 'pending',
    time: Date.UTC(2026, 8, 3, 23, 18, 49),
    details,
  });

  it('marks each option with the judge verdict for that candidate', () => {
    const html = renderEntry(gate({
      prompt: 'Pick a reply',
      options: [
        { id: 'A', label: 'Draft A' },
        { id: 'B', label: 'Draft B' },
      ],
      changes: [
        { optionId: 'A', content: 'first reply' },
        { optionId: 'B', content: 'second reply' },
      ],
      judge: {
        verdict: 'fail',
        attempt: 0,
        maxAttempts: 3,
        judge: '../shared/reply-judge.agentuse',
        candidates: [
          { id: 'A', pass: false, critique: 'Claims Leon retired a supervision interface he never ran.' },
          { id: 'B', pass: true, critique: 'Bounded to the one observed handoff.' },
        ],
      },
    }), { expanded: true });

    expect(html).toContain('approval-judge-strip is-fail');
    expect(html).toContain('approval-judge-strip is-pass');
    expect(html).toContain('Claims Leon retired a supervision interface he never ran.');
    expect(html).toContain('Bounded to the one observed handoff.');
    expect(html.split('judge · attempt 1').length - 1).toBe(2);
  });

  it('shows the slate-level critique above the options, where a passing judge recommends one', () => {
    const html = renderEntry(gate({
      options: [
        { id: 'A', label: 'Draft A' },
        { id: 'B', label: 'Draft B' },
      ],
      changes: [
        { optionId: 'A', content: 'first reply' },
        { optionId: 'B', content: 'second reply' },
      ],
      judge: {
        verdict: 'pass',
        attempt: 0,
        maxAttempts: 3,
        critique: 'Recommend A: it answers the question she asked.',
        candidates: [
          { id: 'A', pass: true, critique: 'Passes 1-10.' },
          { id: 'B', pass: true, critique: 'Passes 1-10.' },
        ],
      },
    }), { expanded: true });

    expect(html).toContain('Recommend A: it answers the question she asked.');
    expect(html.indexOf('Recommend A')).toBeLessThan(html.indexOf('Draft A'));
    expect(html.split('approval-judge-strip is-pass').length - 1).toBe(3);
  });

  it('renders a carried-forward pass as settled rather than a fresh verdict', () => {
    const html = renderEntry(gate({
      options: [{ id: 'B', label: 'Draft B' }],
      changes: [{ optionId: 'B', content: 'second reply' }],
      judge: { verdict: 'pass', attempt: 1, maxAttempts: 3, candidates: [{ id: 'B', pass: true, settled: true }] },
    }), { expanded: true });

    expect(html).toContain('approval-judge-strip is-pass is-settled');
    expect(html).toContain('unchanged · carried forward');
    expect(html).toContain('judge · attempt 2');
  });

  it('renders one strip for a single-draft gate and links the judge session from its meta', () => {
    const html = renderEntry(gate({
      draft: 'the only reply',
      judge: {
        verdict: 'fail',
        attempt: 2,
        maxAttempts: 3,
        judge: '../shared/reply-judge.agentuse',
        critique: 'Reply overclaims the handoff.',
        sessionHref: '/sessions/judge-3?token=t',
      },
    }), { expanded: true });

    expect(html.split('approval-judge-strip').length - 1).toBe(1);
    expect(html).toContain('Reply overclaims the handoff.');
    expect(html).toContain('approval-judge-strip is-fail');
    expect(html).toContain('href="/sessions/judge-3?token=t"');
    expect(html).toContain('judge · attempt 3 ›');
    expect(html).not.toContain('approval-judge-footer');
  });

  it('says the gate passed pre-review when the judge cleared it', () => {
    const html = renderEntry(gate({
      draft: 'the only reply',
      judge: { verdict: 'pass', attempt: 0, maxAttempts: 3 },
    }), { expanded: true });
    expect(html).toContain('approval-judge-strip is-pass');
    expect(html).toContain('passed pre-review');
  });

  it('says the judge never produced a verdict on an error', () => {
    const html = renderEntry(gate({
      draft: 'the only reply',
      judge: { verdict: 'error', attempt: 0, maxAttempts: 3 },
    }), { expanded: true });
    expect(html).toContain('approval-judge-strip is-fail');
    expect(html).toContain('failed pre-review');
  });

  it('labels a verdict as stale when the draft on the card is not the text it judged', () => {
    const html = renderEntry(gate({
      prompt: 'Pick a reply',
      options: [{ id: 'A', label: 'Draft A' }, { id: 'B', label: 'Draft B' }],
      changes: [
        { optionId: 'A', content: 'first reply, now shorter' },
        { optionId: 'B', content: 'second reply' },
      ],
      judge: {
        verdict: 'skipped', attempt: 2, maxAttempts: 3, judge: '../shared/reply-judge.agentuse',
        critique: 'Not judged: pre-review budget spent, escalated to you.',
        previous: {
          verdict: 'fail', attempt: 1, maxAttempts: 3,
          candidates: [
            { id: 'A', pass: false, critique: 'Fails the 280-character limit at 297 characters', fingerprint: fingerprintText('first reply') },
            { id: 'B', pass: false, critique: 'Fails the platform constraint only', fingerprint: fingerprintText('second reply') },
          ],
        },
      },
    }), { expanded: true });

    // A was revised after attempt 2: amber, not red, and the old reason kept as history.
    expect(html).toContain('approval-judge-strip is-stale');
    expect(html).toContain('revised since attempt 2 · not re-judged');
    expect(html).toContain('was: Fails the 280-character limit at 297 characters');
    // B is byte-identical to what the judge failed: still a real fail.
    expect(html).toContain('approval-judge-strip is-fail');
    expect(html).toContain('Fails the platform constraint only');
    expect(html).not.toContain('approval-judge-footer');
  });

  it('labels a verdict as stale when only the media or exact command under unchanged text changed', () => {
    const html = renderEntry(gate({
      prompt: 'Pick a post',
      options: [{ id: 'A', label: 'Draft A' }, { id: 'B', label: 'Draft B' }],
      changes: [
        { optionId: 'A', content: 'same post', mediaUrls: ['https://media.example/new.png'] },
        { optionId: 'B', content: "postctl publish --account @new --body 'same body'", displayContent: 'same body' },
      ],
      judge: {
        verdict: 'skipped', attempt: 2, maxAttempts: 3,
        critique: 'Not judged: pre-review budget spent, escalated to you.',
        previous: {
          verdict: 'fail', attempt: 1, maxAttempts: 3,
          candidates: [
            { id: 'A', pass: false, critique: 'Image shows the wrong product', fingerprint: fingerprintText('same post') },
            { id: 'B', pass: false, critique: 'Posts to the wrong account', fingerprint: fingerprintText('same body') },
          ],
        },
      },
    }), { expanded: true });

    expect(html).toContain('was: Image shows the wrong product');
    expect(html).toContain('was: Posts to the wrong account');
    expect(html).not.toContain('approval-judge-strip is-fail');
  });

  it('carries the not-judged reason on the strip when nothing has ever judged a single draft', () => {
    const html = renderEntry(gate({
      draft: 'the only reply',
      judge: { verdict: 'skipped', attempt: 0, maxAttempts: 2, critique: 'Not judged: returned straight to the reviewer who commented.' },
    }), { expanded: true });
    expect(html).toContain('approval-judge-strip is-fail');
    expect(html).toContain('Not judged: returned straight to the reviewer who commented.');
  });

  it('leaves an unjudged gate exactly as it was', () => {
    const html = renderEntry(gate({ prompt: 'Ship it?', draft: 'the only reply' }), { expanded: true });
    expect(html).not.toContain('approval-judge-strip');
    expect(html).not.toContain('approval-judge-footer');
  });
});

describe('RunChatStatusLine', () => {
  it('says where the Claude chat beside the run stands', () => {
    const at = new Date('2026-12-09T10:30:00').getTime();
    expect(renderToString(<RunChatStatusLine chat={{ state: 'working', at }} />)).toContain('Claude is working in the chat');
    expect(renderToString(<RunChatStatusLine chat={{ state: 'needs-you', at }} />)).toContain('Claude needs you in the chat');
    const done = renderToString(<RunChatStatusLine chat={{ state: 'done', message: 'The new image is on brand.', at }} onOpen={async () => {}} />);
    expect(done).toContain('Claude finished at 10:30');
    expect(done).toContain('The new image is on brand.');
    expect(done).toContain('Open chat');
  });

  it('names the coding agent in the chat', () => {
    const at = new Date('2026-12-09T10:30:00').getTime();
    expect(renderToString(<RunChatStatusLine chat={{ state: 'working', at, client: 'Codex' }} />)).toContain('Codex is working in the chat');
    expect(renderToString(<RunChatStatusLine chat={{ state: 'done', at, client: 'Pi' }} />)).toContain('Pi finished at 10:30');
    expect(renderToString(<ChangeBox id="x" onSend={() => {}} onOpenChat={async () => {}} chat={{ state: 'done', at, client: 'Codex' }} />)).toContain('Open the Codex chat');
  });

  it('opens the coding agent from a plain button until the list of others arrives', () => {
    const html = renderToString(<RunChatButton label="Talk it over with Codex" title="t" canSwitch onOpen={() => {}} onPicked={() => {}} onError={() => {}} />);
    expect(html).toContain('Talk it over with Codex');
    expect(html).not.toContain('run-chat-button-arrow');
  });

  it('offers the coding agent the Mac app would open, or any one when none is installed', () => {
    const original = (globalThis as { window?: unknown }).window;
    try {
      (globalThis as { window?: unknown }).window = { agentuseDesktop: { runChatAgentName: async () => null } };
      expect(renderToString(<ChangeBox id="x" onSend={() => {}} onOpenChat={async () => {}} />)).toContain('Talk it over with a coding agent');
    } finally {
      (globalThis as { window?: unknown }).window = original;
    }
  });

  it('sits above the change box, which then offers the open chat', () => {
    const html = renderToString(<ChangeBox id="x" onSend={() => {}} onOpenChat={async () => {}} chat={{ state: 'done', at: 0 }} />);
    expect(html.indexOf('run-chat-status')).toBeLessThan(html.indexOf('change-box'));
    expect(html).toContain('Open the Claude chat');
    expect(renderToString(<ChangeBox id="x" onSend={() => {}} onOpenChat={async () => {}} />)).toContain('Talk it over with Claude');
  });
});

describe('CodingAgents on home', () => {
  it('lists the Mac app\'s Claude chats and other coding agents, newest first, each linking to its run', () => {
    const now = Date.now();
    const html = renderToString(<CodingAgents
      chats={[
        { project: 'cs', sessionId: 'run 1', agentName: 'process-fastmail-support', state: 'working', at: now - 60_000 },
        { project: 'cs', sessionId: 'run2', agentName: 'image-inspiration', state: 'done', message: 'Redid the image.', at: now - 120_000 },
        { project: 'cs', sessionId: 'run4', agentName: 'weekly-digest', state: 'needs-you', client: 'Pi', at: now - 180_000 },
      ]}
      agents={[{ project: 'cs', sessionId: 'run3', agentName: 'x-news-post', client: 'Codex', action: 'Read the run', at: now }]}
    />);
    expect(html).toContain('Coding agents on your runs');
    expect(html).toContain('process-fastmail-support');
    expect(html).toContain('Claude is working');
    expect(html).toContain('Claude finished');
    expect(html).toContain('Pi needs you');
    expect(html).toContain('Redid the image.');
    expect(html).toContain('href="/sessions/run%201?project=cs"');
    expect(html).toContain('Codex: Read the run');
    expect(html.indexOf('x-news-post')).toBeLessThan(html.indexOf('process-fastmail-support'));
    expect(html.match(/class="attn-dismiss"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Close Codex on x-news-post"');
  });

  it('shows a coding agent that swept many runs as one row, led by its newest run', () => {
    const now = Date.now();
    const sweep = ['a', 'b', 'c'].map((id, index) => ({ project: 'cs', sessionId: `run-${id}`, agentName: `agent-${id}`, client: 'Claude Code', action: 'Read the run', at: now - index * 1000 }));
    const html = renderToString(<CodingAgents chats={[]} agents={[...sweep, { project: 'cs', sessionId: 'run-z', agentName: 'agent-z', client: 'Codex', action: 'Read the run', at: now - 5000 }]} />);
    expect(html.match(/run-chat-row /g)).toHaveLength(2);
    expect(html).toContain('On 3 runs, last agent-a');
    expect(html).toContain('href="/sessions/run-a?project=cs"');
    expect(html).toContain('aria-label="Close Claude Code on 3 runs"');
    expect(html).toContain('Codex: Read the run');
  });
});

describe('CodingAgentActivityLine', () => {
  it('says what the coding agent last did on the run, never that it is done', () => {
    const html = renderToString(<CodingAgentActivityLine activity={{ client: 'Codex', action: 'Read steps 3, 4', at: Date.now() }} />);
    expect(html).toContain('Codex worked on this run');
    expect(html).toContain('Last did: Read steps 3, 4');
    expect(html).not.toContain('finished');
  });

  it('shows under the change box next to the Claude chat', () => {
    const html = renderToString(<ChangeBox id="x" onSend={() => {}} chat={{ state: 'working', at: 0 }} codingAgents={[{ client: 'Codex', action: 'Read the run', at: 0 }]} />);
    expect(html.indexOf('Claude is working')).toBeLessThan(html.indexOf('Codex worked on this run'));
    expect(html.indexOf('Codex worked on this run')).toBeLessThan(html.indexOf('change-box'));
  });
});
