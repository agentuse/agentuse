import { describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { __testing } from '../src/cli/serve';
import { SESSION_SSE_IDLE_INTERVAL_MS, SESSION_SSE_LIVE_INTERVAL_MS } from '../src/cli/serve/sse';
import { sessionViewToken, validateSessionToken } from '../src/utils/session-token';
import { getStorageState, initStorage } from '../src/storage';
import { getSessionStorageDir } from '../src/storage/paths';
import { SessionManager } from '../src/session';

describe('session view token', () => {
  it('is empty on local (no api key) so links omit it', () => {
    expect(sessionViewToken('session-1', undefined)).toBe('');
  });

  it('mints a stable, session-scoped HMAC when an api key is set', () => {
    const a = sessionViewToken('session-1', 'key-A');
    const b = sessionViewToken('session-1', 'key-A');
    expect(a).toBe(b);
    expect(a.length).toBeGreaterThan(0);
    // Different session id or different key -> different token.
    expect(sessionViewToken('session-2', 'key-A')).not.toBe(a);
    expect(sessionViewToken('session-1', 'key-B')).not.toBe(a);
  });

  it('authorizes everything on local (no api key)', () => {
    expect(validateSessionToken(undefined, 'session-1', undefined)).toBe(true);
    expect(validateSessionToken('anything', 'session-1', undefined)).toBe(true);
  });

  it('requires the correct token when an api key is set', () => {
    const token = sessionViewToken('session-1', 'key-A');
    expect(validateSessionToken(token, 'session-1', 'key-A')).toBe(true);
    expect(validateSessionToken('wrong', 'session-1', 'key-A')).toBe(false);
    expect(validateSessionToken(undefined, 'session-1', 'key-A')).toBe(false);
  });

  it("a token for session A does not validate session B", () => {
    const tokenA = sessionViewToken('session-A', 'key-A');
    expect(validateSessionToken(tokenA, 'session-A', 'key-A')).toBe(true);
    expect(validateSessionToken(tokenA, 'session-B', 'key-A')).toBe(false);
  });

  it('does not throw on a malformed token of the wrong length', () => {
    expect(validateSessionToken('x', 'session-1', 'key-A')).toBe(false);
  });
});

describe('background session failures', () => {
  it('surfaces a failed continuation on the ended session it failed to restart', () => {
    const session = __testing.applyBackgroundSessionFailure(
      { sessionStatus: 'completed' },
      { status: 'continue', message: 'Missing tools snapshot', at: Date.now() },
    );
    expect(session.errorMessage).toBe("Couldn't continue this session: Missing tools snapshot");
  });

  it('does not attach an old approval failure after its gate has closed', () => {
    const session = __testing.applyBackgroundSessionFailure(
      { sessionStatus: 'completed' },
      { status: 'approved', message: 'worker exited', at: Date.now() },
    );
    expect(session.errorMessage).toBeUndefined();
  });
});

describe('generic approval Slack lifecycle prompt', () => {
  it('keeps resuming, failed, and completed Slack updates eligible without an input prompt', () => {
    const approval = {
      sessionId: 'session-generic',
      sessionStatus: 'suspended',
      approvalKind: 'tool_approval',
      toolApproval: {
        approvalId: 'approval-1',
        toolCallId: 'call-1',
        toolName: 'publish',
        canonicalInput: '{"canonical":true}',
        signedRawInput: '{"title":"signed"}',
      },
      agent: { id: 'agents/publisher', name: 'Publisher' },
    } as any;

    const prompt = __testing.approvalSlackStatusPrompt(approval);
    expect(prompt).toBe('Approve execution of publish?');
    for (const status of ['resuming', 'failed', 'completed']) {
      expect({ status, prompt }).toMatchObject({ status, prompt: 'Approve execution of publish?' });
    }
  });

  it('preserves an explicit approval prompt', () => {
    expect(__testing.approvalSlackStatusPrompt({
      prompt: 'Approve the reviewed campaign?',
      approvalKind: 'tool_approval',
      toolApproval: { toolName: 'publish' },
    } as any)).toBe('Approve the reviewed campaign?');
  });
});

describe('agent revision continuation reconciliation', () => {
  const projectId = 'content';
  const sessionId = '01REVISIONSESSION00000000000';

  it('defers reconciliation while request-changes is reopening the revision', () => {
    expect(__testing.isAgentRevisionContinuationInFlight(
      projectId,
      sessionId,
      new Set([`revision:${projectId}:${sessionId}`]),
      new Map(),
    )).toBe(true);
  });

  it('defers reconciliation after the continuation starts but before worker status updates', () => {
    expect(__testing.isAgentRevisionContinuationInFlight(
      projectId,
      sessionId,
      new Set(),
      new Map([[`${projectId}:${sessionId}`, Promise.resolve()]]),
    )).toBe(true);
  });

  it('allows reconciliation after the request and continuation have settled', () => {
    expect(__testing.isAgentRevisionContinuationInFlight(
      projectId,
      sessionId,
      new Set(),
      new Map(),
    )).toBe(false);
  });
});

describe('agent draft continuation reconciliation', () => {
  const projectId = 'content';
  const jobId = '01DRAFTJOB0000000000000000';

  it('defers reconciliation while a draft action holds the mutation lock', () => {
    expect(__testing.isAgentDraftContinuationInFlight(
      projectId,
      jobId,
      new Set([`draft:${projectId}:${jobId}`]),
      new Map(),
      new Map(),
    )).toBe(true);
  });

  it('defers reconciliation after the continuation starts but before the session reopens', () => {
    expect(__testing.isAgentDraftContinuationInFlight(
      projectId,
      jobId,
      new Set(),
      new Map([[`${projectId}:${jobId}`, Promise.resolve()]]),
      new Map(),
    )).toBe(true);
  });

  it('defers reconciliation while an approval resume is still running', () => {
    expect(__testing.isAgentDraftContinuationInFlight(
      projectId,
      jobId,
      new Set(),
      new Map(),
      new Map([[`${projectId}:${jobId}`, Promise.resolve()]]),
    )).toBe(true);
  });

  it('allows reconciliation once nothing is in flight for this draft', () => {
    expect(__testing.isAgentDraftContinuationInFlight(
      projectId,
      jobId,
      new Set([`draft:${projectId}:other`]),
      new Map(),
      new Map(),
    )).toBe(false);
  });
});

describe('agent revision transcript evidence', () => {
  it('keeps the latest continuation and terminal error when a resumed run exceeds the evidence cap', () => {
    const logs = [
      {
        id: '1',
        type: 'tool',
        tool: 'subagent__pr',
        status: 'error',
        title: 'subagent__pr error',
        details: { input: 'x'.repeat(300), errorMessage: 'The first MCP startup failed.' },
      },
      {
        id: '2',
        type: 'text',
        title: 'User response',
        message: 'Try again for the second time',
      },
      {
        id: '3',
        type: 'tool',
        tool: 'subagent__pr',
        status: 'error',
        title: 'subagent__pr error',
        details: { input: 'x'.repeat(300), errorMessage: 'The second MCP startup failed.' },
      },
      {
        id: '4',
        type: 'text',
        title: 'User response',
        message: 'Try again for the third time',
      },
      {
        id: '5',
        type: 'tool',
        tool: 'subagent__release',
        status: 'error',
        title: 'subagent__release error',
        details: { input: 'Release PR 104', errorMessage: 'The release worker stopped.' },
      },
    ];

    const transcript = __testing.buildRunTranscript(logs as any, 360, {
      focus: 'latest-attempt',
      terminal: {
        status: 'error',
        errorCode: 'CASCADE_ORPHANED',
        errorMessage: 'Our servers are currently overloaded. Please try again later.',
      },
    });

    expect(transcript).toContain('User continuation:\nTry again for the third time');
    expect(transcript).toContain('subagent__release');
    expect(transcript).toContain('Current terminal error (CASCADE_ORPHANED)');
    expect(transcript).toContain('Our servers are currently overloaded');
    expect(transcript).not.toContain('The first MCP startup failed');
    expect(transcript).not.toContain('The second MCP startup failed');
    expect(transcript).not.toContain('Try again for the second time');
  });

  it('includes a terminal failure even when the session has no transcript logs', () => {
    expect(__testing.buildRunTranscript(undefined, 6000, {
      focus: 'latest-attempt',
      terminal: { status: 'error', errorCode: 'TIMEOUT', errorMessage: 'The latest attempt timed out.' },
    })).toBe('Transcript scope: latest execution attempt.\n\nCurrent terminal error (TIMEOUT):\nThe latest attempt timed out.');
  });
});

describe('header-gate exemption (capability routes)', () => {
  const capabilityRoutes = [
    '/sessions/abc',
    '/sessions/abc/decision',
    '/sessions/abc/continue',
    '/sessions/abc/resume',
    '/sessions/abc/status',
    '/sessions/abc/stop',
    '/sessions/abc/started',
    '/sessions/abc/finished',
    '/sessions/abc/reopen',
    '/sessions/abc/events',
    '/sessions/abc/learnings',
    '/sessions/abc/learnings/rule-1/discard',
    '/sessions/abc/agent-rule',
    '/sessions/abc/artifacts-list',
    '/sessions/abc/artifacts/review%2Fplan.md',
    '/sessions/abc/tool-artifacts/session%2Fmessage%2Fartifact%2Ftool-output.txt',
  ];

  it('exempts the session page and its action subroutes on the non-API surface', () => {
    for (const route of capabilityRoutes) {
      expect(__testing.isHeaderGateExemptRoute(route, false)).toBe(true);
    }
  });

  it('applies local, API-key, session-token, missing, and wrong-session auth consistently', () => {
    const apiKey = 'operator-secret';
    const sessionToken = sessionViewToken('abc', apiKey);
    const wrongSessionToken = sessionViewToken('different-session', apiKey);

    for (const route of capabilityRoutes) {
      expect(__testing.isHeaderGateExemptRoute(route, false)).toBe(true);
      expect(__testing.isSessionCapabilityAuthorized({ sessionId: 'abc' })).toBe(true);
      expect(__testing.isSessionCapabilityAuthorized({
        sessionId: 'abc',
        apiKey,
        authorization: `Bearer ${apiKey}`,
      })).toBe(true);
      expect(__testing.isSessionCapabilityAuthorized({
        sessionId: 'abc',
        apiKey,
        sessionToken,
      })).toBe(true);
      expect(__testing.isSessionCapabilityAuthorized({ sessionId: 'abc', apiKey })).toBe(false);
      expect(__testing.isSessionCapabilityAuthorized({
        sessionId: 'abc',
        apiKey,
        sessionToken: wrongSessionToken,
      })).toBe(false);
    }
  });

  it("shows the session's own learnings on a cascaded gate, not the leaf's", () => {
    // A manager parked on a delegated child is titled with its own agent and its
    // log counts its own applied learnings, so the panel must read that store.
    // Following originAgent showed an empty box (and hid the manager's over-cap
    // warning) whenever the leaf had captured nothing yet.
    const manager = { id: 'agents/manager', filePath: '/p/agents/manager.agentuse' };
    const leaf = { id: 'agents/leaf', filePath: '/p/agents/leaf.agentuse' };

    expect(__testing.sessionLearningTargetAgent({ agent: manager, originAgent: leaf })).toBe(manager);
    // A session with no cascade is unaffected.
    expect(__testing.sessionLearningTargetAgent({ agent: leaf })).toBe(leaf);
  });

  it('keeps the agent-level learning routes behind the operator gate', () => {
    // A session-view link is handed out to reviewers; these routes rewrite the
    // agent's own `.agentuse` file, so they must stay on the operator surface
    // rather than riding a session token like the capability routes above.
    for (const route of ['/agents/learnings', '/agents/learnings/tidy', '/agents/learnings/undo']) {
      expect(__testing.isHeaderGateExemptRoute(route, false)).toBe(false);
      expect(__testing.isHeaderGateExemptRoute(route, true)).toBe(false);
    }
  });

  it('never offers a source-rewriting tidy action to a token-only reviewer', () => {
    const apiKey = 'operator-secret';
    expect(__testing.isOperatorRequest(undefined, undefined)).toBe(true);
    expect(__testing.isOperatorRequest(`Bearer ${apiKey}`, apiKey)).toBe(true);
    // Session tokens are intentionally not an input: they authorize review,
    // not mutation of the agent source file.
    expect(__testing.isOperatorRequest(undefined, apiKey)).toBe(false);
  });

  it('serves the app shell on the tidy-up page so a direct link to it works', () => {
    // The page is where a tidy-up reports progress and offers its undo, so it is
    // linked to and reloaded directly; without this it 404s on a hard load.
    expect(__testing.isSpaPageRoute('/learnings/tidy')).toBe(true);
    expect(__testing.isSpaPageRoute('/onboarding')).toBe(true);
    expect(__testing.isSpaPageRoute('/results')).toBe(true);
    expect(__testing.isSpaPageRoute('/learnings')).toBe(false);
    // The side panel loads the reviser's first screen as its own page.
    expect(__testing.isSpaPageRoute('/revise')).toBe(true);
  });

  it('rejects an explicitly wrong project even when the session token is valid', () => {
    const apiKey = 'operator-secret';
    const sessionToken = sessionViewToken('abc', apiKey);
    expect(__testing.isSessionCapabilityAuthorized({
      sessionId: 'abc',
      apiKey,
      sessionToken,
    })).toBe(true);

    expect(__testing.selectSessionProjects(
      [{ id: 'project-a' }, { id: 'project-b' }],
      'project-other'
    )).toEqual({
      success: false,
      status: 404,
      code: 'PROJECT_NOT_FOUND',
      message: 'Project not found: project-other',
    });
    expect(__testing.selectSessionProjects(
      [{ id: 'project-a' }, { id: 'project-b' }],
      'project-b'
    )).toEqual({
      success: true,
      projects: [{ id: 'project-b' }],
    });
  });

  it('keeps the /sessions LIST page header-gated', () => {
    expect(__testing.isHeaderGateExemptRoute('/sessions', false)).toBe(false);
  });

  it('keeps the JSON twins header-gated (security boundary)', () => {
    // /api/sessions/:id and /api/sessions normalize to these routePaths with
    // isApi=true; they must NOT be exempt or they become unauthenticated.
    for (const route of capabilityRoutes) {
      expect(__testing.isHeaderGateExemptRoute(route, true)).toBe(false);
    }
    expect(__testing.isHeaderGateExemptRoute('/sessions', true)).toBe(false);
  });

  it('keeps legacy approval routes exempt (token-authenticated)', () => {
    expect(__testing.isHeaderGateExemptRoute('/approvals/abc', false)).toBe(true);
    expect(__testing.isHeaderGateExemptRoute('/approvals/abc/decision', true)).toBe(true);
  });

  it('does not exempt list event streams', () => {
    expect(__testing.isHeaderGateExemptRoute('/approvals/events', false)).toBe(false);
    expect(__testing.isHeaderGateExemptRoute('/approvals/events', true)).toBe(false);
    expect(__testing.isHeaderGateExemptRoute('/sessions/events', false)).toBe(false);
    expect(__testing.isHeaderGateExemptRoute('/sessions/events', true)).toBe(false);
  });

  it('exempts only the browser page of the MCP OAuth callback', () => {
    expect(__testing.isHeaderGateExemptRoute('/mcp/oauth/callback', false)).toBe(true);
    expect(__testing.isHeaderGateExemptRoute('/mcp/oauth/callback', true)).toBe(false);
    expect(__testing.isHeaderGateExemptRoute('/agents/mcp/login', true)).toBe(false);
  });

  it('does not exempt unrelated routes', () => {
    expect(__testing.isHeaderGateExemptRoute('/agents', false)).toBe(false);
    expect(__testing.isHeaderGateExemptRoute('/sessionsfoo', false)).toBe(false);
  });
});

describe('session list helpers', () => {
  it('stamps a repeatable run path only for an agent loaded inside the served scope', () => {
    const project = {
      id: 'demo',
      root: '/workspace/project',
      scopeRoot: '/workspace/project/agents',
      agentFiles: ['inbox.agentuse'],
      envFile: '/workspace/project/.env',
    };

    expect(__testing.toAgentRunPath(project, '/workspace/project/agents/inbox.agentuse')).toBe('inbox.agentuse');
    expect(__testing.toAgentRunPath(project, '/workspace/project/agents/removed.agentuse')).toBeUndefined();
    expect(__testing.toAgentRunPath(project, '/state/changesets/reviser.agentuse')).toBeUndefined();
  });

  it('derives a stable public purpose from a durable revision record', () => {
    expect(__testing.agentRevisionSessionPurpose({
      originSessionId: '01ORIGINSESSION000000000000',
      targetAgentName: 'Support triage',
    })).toEqual({
      kind: 'agent-revision',
      originSessionId: '01ORIGINSESSION000000000000',
      targetAgentName: 'Support triage',
    });
  });

  it('omits the origin from the purpose of a source-only revision', () => {
    expect(__testing.agentRevisionSessionPurpose({ targetAgentName: 'Support triage' })).toEqual({
      kind: 'agent-revision',
      targetAgentName: 'Support triage',
    });
  });

  it('partitions SSE snapshots by the mock filter', () => {
    const realOnly = __testing.sessionListStreamKey(new URL('http://localhost/sessions/events'));
    const include = __testing.sessionListStreamKey(new URL('http://localhost/sessions/events?mock=include'));
    const only = __testing.sessionListStreamKey(new URL('http://localhost/sessions/events?mock=only'));

    expect(new Set([realOnly, include, only]).size).toBe(3);
  });

  it('partitions SSE snapshots by project', () => {
    const all = __testing.sessionListStreamKey(new URL('http://localhost/sessions/events'));
    const a = __testing.sessionListStreamKey(new URL('http://localhost/sessions/events?project=a'));
    const b = __testing.sessionListStreamKey(new URL('http://localhost/sessions/events?project=b'));

    expect(new Set([all, a, b]).size).toBe(3);
  });

  it('partitions SSE snapshots by sort order', () => {
    const updated = __testing.sessionListStreamKey(new URL('http://localhost/sessions/events'));
    const created = __testing.sessionListStreamKey(new URL('http://localhost/sessions/events?sort=created'));

    expect(updated).not.toBe(created);
  });

  const rows = [
    {
      projectId: 'project-1',
      multiProject: false,
      session: {
        sessionId: 'sess-abc',
        agent: { id: 'agents/review', name: 'Review agent', description: 'Reviews drafts' },
        status: 'completed',
        trigger: 'scheduled' as const,
        createdAt: Date.UTC(2026, 4, 1),
        updatedAt: Date.UTC(2026, 4, 1),
      },
    },
  ];

  it('defaults session list activity windows to 24 hours and allows all history', () => {
    const now = Date.UTC(2026, 4, 6);

    expect(__testing.sessionListUpdatedAfter(new URL('http://127.0.0.1:12233/sessions'), now))
      .toBe(now - 24 * 60 * 60 * 1000);
    expect(__testing.sessionListUpdatedAfter(new URL('http://127.0.0.1:12233/sessions?window=6h'), now))
      .toBe(now - 6 * 60 * 60 * 1000);
    expect(__testing.sessionListUpdatedAfter(new URL('http://127.0.0.1:12233/sessions?hours=1'), now))
      .toBe(now - 1 * 60 * 60 * 1000);
    expect(__testing.sessionListUpdatedAfter(new URL('http://127.0.0.1:12233/sessions?days=30'), now))
      .toBe(now - 30 * 24 * 60 * 60 * 1000);
    expect(__testing.sessionListUpdatedAfter(new URL('http://127.0.0.1:12233/sessions?window=all'), now))
      .toBeUndefined();
  });

  it('matches the agent filter against partial agent names and ids', () => {
    const session = rows[0]!.session;

    expect(__testing.sessionMatchesAgentFilter(session, 'review')).toBe(true);
    expect(__testing.sessionMatchesAgentFilter(session, 'agents/rev')).toBe(true);
    expect(__testing.sessionMatchesAgentFilter(session, 'VIEW AG')).toBe(true);
    expect(__testing.sessionMatchesAgentFilter(session, 'research')).toBe(false);
  });

  it('matches the incomplete status filter by its error code and a person as the blocker', () => {
    const incomplete = { ...rows[0]!.session, status: 'error', errorCode: 'INCOMPLETE', errorCause: 'waiting_on_human' };
    const brokenIncomplete = { ...rows[0]!.session, status: 'error', errorCode: 'INCOMPLETE', errorCause: 'missing_tool' };
    const ordinaryError = { ...rows[0]!.session, status: 'error', errorCode: 'EXECUTION_ERROR' };

    expect(__testing.sessionMatchesStatusFilter(incomplete, 'incomplete')).toBe(true);
    expect(__testing.sessionMatchesStatusFilter(ordinaryError, 'incomplete')).toBe(false);
    // A declared blocker that is something broken is a failure, not incomplete.
    expect(__testing.sessionMatchesStatusFilter(brokenIncomplete, 'incomplete')).toBe(false);
    expect(__testing.sessionMatchesStatusFilter(brokenIncomplete, 'error')).toBe(true);
    // The two filters partition the errors: `error` means a crash, so the
    // Failed chip never re-lists what the Incomplete chip already holds.
    expect(__testing.sessionMatchesStatusFilter(incomplete, 'error')).toBe(false);
    expect(__testing.sessionMatchesStatusFilter(ordinaryError, 'error')).toBe(true);
    expect(__testing.sessionMatchesStatusFilter(incomplete, undefined)).toBe(true);
  });

  it('partitions idle from ordinary successful completions', () => {
    const done = { ...rows[0]!.session, status: 'completed' };
    const explicitComplete = { ...done, outcome: 'complete' as const };
    const idle = { ...done, outcome: 'idle' as const };

    expect(__testing.sessionMatchesStatusFilter(done, 'completed')).toBe(true);
    expect(__testing.sessionMatchesStatusFilter(explicitComplete, 'completed')).toBe(true);
    expect(__testing.sessionMatchesStatusFilter(idle, 'completed')).toBe(false);
    expect(__testing.sessionMatchesStatusFilter(idle, 'idle')).toBe(true);
    expect(__testing.sessionMatchesStatusFilter(done, 'idle')).toBe(false);
  });

  it('matches durable preparing sessions without folding them into running', () => {
    const preparing = { ...rows[0]!.session, status: 'preparing' };

    expect(__testing.sessionMatchesStatusFilter(preparing, 'preparing')).toBe(true);
    expect(__testing.sessionMatchesStatusFilter(preparing, 'running')).toBe(false);
  });

  it('excludes mock sessions by default and honors include/only', () => {
    const real: { mock?: boolean } = {};
    const mock = { mock: true };

    // Default (no param / junk param) -> ops views show only real runs.
    expect(__testing.parseSessionMockFilter(undefined)).toBe('exclude');
    expect(__testing.parseSessionMockFilter('bogus')).toBe('exclude');
    expect(__testing.sessionMatchesMockFilter(real, 'exclude')).toBe(true);
    expect(__testing.sessionMatchesMockFilter(mock, 'exclude')).toBe(false);

    expect(__testing.parseSessionMockFilter('include')).toBe('include');
    expect(__testing.sessionMatchesMockFilter(real, 'include')).toBe(true);
    expect(__testing.sessionMatchesMockFilter(mock, 'include')).toBe(true);

    expect(__testing.parseSessionMockFilter('only')).toBe('only');
    expect(__testing.sessionMatchesMockFilter(real, 'only')).toBe(false);
    expect(__testing.sessionMatchesMockFilter(mock, 'only')).toBe(true);
  });

  it('partitions SSE snapshots by the search query', () => {
    const none = __testing.sessionListStreamKey(new URL('http://localhost/sessions/events'));
    const refund = __testing.sessionListStreamKey(new URL('http://localhost/sessions/events?q=refund'));
    const invoice = __testing.sessionListStreamKey(new URL('http://localhost/sessions/events?q=invoice'));

    expect(new Set([none, refund, invoice]).size).toBe(3);
  });

  it('matches a search query against agent id and name before reading any transcript', () => {
    const session = rows[0]!.session;

    expect(__testing.sessionMatchesSearchIdentity(session, 'review')).toBe(true);
    expect(__testing.sessionMatchesSearchIdentity(session, 'agents/rev')).toBe(true);
    expect(__testing.sessionMatchesSearchIdentity(session, 'review agent')).toBe(true);
    expect(__testing.sessionMatchesSearchIdentity(session, 'refund')).toBe(false);
  });

  it('bounds how many transcripts one search may read', () => {
    expect(__testing.SESSION_SEARCH_SCAN_LIMIT).toBeGreaterThan(0);
    expect(__testing.SESSION_SEARCH_SCAN_LIMIT).toBeLessThanOrEqual(1_000);
  });

  it('splits the window into the counts the list chips render', () => {
    const counts = __testing.sessionStatusCounts([
      { status: 'running' },
      { status: 'preparing' },
      // A parent parked on a running child is live work, not a human gate.
      { status: 'suspended', subagentActive: true },
      // A real human gate belongs to none of the three chips, but still to All.
      { status: 'suspended' },
      { status: 'completed' },
      { status: 'completed' },
      { status: 'completed', outcome: 'idle' },
      { status: 'error' },
      // Waiting on a person: its own chip, never counted as a crash.
      { status: 'error', errorCode: 'INCOMPLETE', errorCause: 'waiting_on_human' },
      // Declared incomplete because something is broken: a failure.
      { status: 'error', errorCode: 'INCOMPLETE', errorCause: 'missing_tool' },
    ]);

    expect(counts).toEqual({ all: 10, running: 3, done: 2, idle: 1, failed: 2, incomplete: 1 });
  });

  it('keeps the sessions SSE list refresh at the old page polling cadence', () => {
    expect(__testing.SESSION_LIST_SSE_INTERVAL_MS).toBe(10_000);
  });

  it('keeps individual session SSE fast only while live', () => {
    expect(SESSION_SSE_LIVE_INTERVAL_MS).toBe(500);
    expect(SESSION_SSE_IDLE_INTERVAL_MS).toBe(10_000);
  });
});

describe('incomplete API response', () => {
  it('returns 422, failure status, stable error code, and useful final output', () => {
    expect(__testing.workerExecutionErrorResponse({
      success: false,
      error: { code: 'INCOMPLETE', message: 'Login expired' },
      result: {
        text: 'Partial diagnostic output',
        duration: 125,
        toolCalls: 2,
        sessionId: 'session-1',
      },
    })).toEqual({
      status: 422,
      body: {
        success: false,
        status: 'incomplete',
        error: { code: 'INCOMPLETE', message: 'Login expired' },
        result: {
          text: 'Partial diagnostic output',
          duration: 125,
          toolCalls: 2,
          sessionId: 'session-1',
        },
      },
    });
  });
});

describe('session trigger persistence', () => {
  it('defaults to manual and records an explicit trigger', async () => {
    const originalXdgDataHome = process.env.XDG_DATA_HOME;
    const projectRoot = await mkdtemp(join(tmpdir(), 'agentuse-trigger-'));
    process.env.XDG_DATA_HOME = projectRoot;
    try {
      await initStorage(projectRoot);
      const sessionManager = new SessionManager();
      const base = {
        agent: { id: 'agents/review', name: 'review', isSubAgent: false },
        model: 'demo:test',
        version: 'test',
        config: {},
        project: { root: projectRoot, cwd: projectRoot },
      };

      const manualId = await sessionManager.createSession({ ...base });
      const manual = await sessionManager.getSession(manualId, 'agents/review');
      expect(manual?.trigger).toBe('manual');

      const scheduledId = await sessionManager.createSession({ ...base, trigger: 'scheduled' });
      const scheduled = await sessionManager.getSession(scheduledId, 'agents/review');
      expect(scheduled?.trigger).toBe('scheduled');
    } finally {
      if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = originalXdgDataHome;
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('session final response', () => {
  it('returns the latest assistant text while ignoring continuation user text', async () => {
    const originalXdgDataHome = process.env.XDG_DATA_HOME;
    const projectRoot = await mkdtemp(join(tmpdir(), 'agentuse-final-response-'));
    process.env.XDG_DATA_HOME = projectRoot;
    try {
      await initStorage(projectRoot);
      const sessionManager = new SessionManager();
      const agentId = 'agents/feed';
      const sessionId = await sessionManager.createSession({
        agent: { id: agentId, name: 'feed', isSubAgent: false },
        model: 'demo:test',
        version: 'test',
        config: {},
        project: { root: projectRoot, cwd: projectRoot },
      });
      const messageId = await sessionManager.createMessage(sessionId, agentId, {
        user: { prompt: { task: 'prepare update' } },
        assistant: {
          system: [],
          modelID: 'demo:test',
          providerID: 'demo',
          mode: 'build',
          path: { cwd: projectRoot, root: projectRoot },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });

      await sessionManager.addPart(sessionId, agentId, messageId, {
        type: 'text', text: 'Initial response', time: { start: 1, end: 1 },
      } as any);
      await sessionManager.addPart(sessionId, agentId, messageId, {
        type: 'text', role: 'user', synthetic: true, text: 'Make it shorter', time: { start: 2, end: 2 },
      } as any);
      await sessionManager.addPart(sessionId, agentId, messageId, {
        type: 'text', text: 'Final concise response', time: { start: 3, end: 3 },
      } as any);

      expect(await sessionManager.getLastAssistantText(sessionId, agentId)).toBe('Final concise response');
    } finally {
      if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = originalXdgDataHome;
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('session tree stopping', () => {
  it('uses the latest initialized project when stopping sessions', async () => {
    const originalXdgDataHome = process.env.XDG_DATA_HOME;
    const dataHome = await mkdtemp(join(tmpdir(), 'agentuse-stop-switch-'));
    const projectA = join(dataHome, 'project-a');
    const projectB = join(dataHome, 'project-b');
    process.env.XDG_DATA_HOME = dataHome;

    try {
      await initStorage(projectA);
      await initStorage(projectB);
      expect((await getStorageState()).dir).toBe(await getSessionStorageDir(projectB));

      const targetManager = new SessionManager();
      const sessionId = await targetManager.createSession({
        agent: { id: 'agents/target', name: 'target', isSubAgent: false },
        model: 'demo:test',
        version: 'test',
        config: {},
        project: {
          root: projectB,
          cwd: projectB,
        },
      });

      await initStorage(projectA);
      expect((await getStorageState()).dir).toBe(await getSessionStorageDir(projectA));
      await initStorage(projectB);
      expect((await getStorageState()).dir).toBe(await getSessionStorageDir(projectB));

      const stoppingManager = new SessionManager();
      const stopped = await stoppingManager.stopSessionTree(sessionId);

      expect(stopped.map((entry) => entry.sessionId)).toEqual([sessionId]);
      expect(stopped[0]?.stopped).toBe(true);

      const found = await stoppingManager.findSession(sessionId);
      expect(found?.session.status).toBe('error');
      expect(found?.session.error?.code).toBe('USER_STOPPED');
    } finally {
      if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = originalXdgDataHome;
      await rm(dataHome, { recursive: true, force: true });
    }
  });

  it('recursively marks running parent and subagent sessions as stopped', async () => {
    const originalXdgDataHome = process.env.XDG_DATA_HOME;
    const projectRoot = await mkdtemp(join(tmpdir(), 'agentuse-stop-tree-'));
    process.env.XDG_DATA_HOME = projectRoot;
    try {
      await initStorage(projectRoot);
      const parentManager = new SessionManager();
      const base = {
        model: 'demo:test',
        version: 'test',
        config: {},
        project: { root: projectRoot, cwd: projectRoot },
      };

      const parentId = await parentManager.createSession({
        ...base,
        agent: { id: 'agents/parent', name: 'parent', isSubAgent: false },
      });
      const parentMessageId = await parentManager.createMessage(parentId, 'agents/parent', {
        user: { prompt: { task: 'parent task' } },
        assistant: {
          system: [],
          modelID: 'demo:test',
          providerID: 'demo',
          mode: 'build',
          path: { cwd: projectRoot, root: projectRoot },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });
      const parentApprovalPartId = await parentManager.addPart(parentId, 'agents/parent', parentMessageId, {
        type: 'tool',
        tool: 'await_human',
        state: {
          status: 'pending',
          input: { prompt: 'Approve parent?' },
          resumePayload: { kind: 'await_human', resumeToken: 'parent-token' },
          suspendedAt: Date.UTC(2026, 4, 1),
        },
      } as any);

      const childManager = new SessionManager();
      childManager.setParentPath(parentManager.getFullPath()!);
      const childId = await childManager.createSession({
        ...base,
        parentSessionID: parentId,
        agent: { id: 'agents/child', name: 'child', isSubAgent: true },
      });
      const childMessageId = await childManager.createMessage(childId, 'agents/child', {
        user: { prompt: { task: 'child task' } },
        assistant: {
          system: [],
          modelID: 'demo:test',
          providerID: 'demo',
          mode: 'build',
          path: { cwd: projectRoot, root: projectRoot },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });
      const childApprovalPartId = await childManager.addPart(childId, 'agents/child', childMessageId, {
        type: 'tool',
        tool: 'await_human',
        state: {
          status: 'pending',
          input: { prompt: 'Approve child?' },
          resumePayload: { kind: 'await_human', resumeToken: 'child-token' },
          suspendedAt: Date.UTC(2026, 4, 1),
        },
      } as any);

      const grandchildManager = new SessionManager();
      grandchildManager.setParentPath(childManager.getFullPath()!);
      const grandchildId = await grandchildManager.createSession({
        ...base,
        parentSessionID: childId,
        agent: { id: 'agents/grandchild', name: 'grandchild', isSubAgent: true },
      });
      await grandchildManager.setSessionCompleted(grandchildId, 'agents/grandchild');

      const stopped = await parentManager.stopSessionTree(parentId);

      expect(stopped.map((entry) => entry.sessionId)).toEqual([parentId, childId, grandchildId]);
      expect(stopped.map((entry) => entry.stopped)).toEqual([true, true, false]);

      const parent = await parentManager.findSession(parentId);
      const child = await parentManager.findSession(childId);
      const grandchild = await parentManager.findSession(grandchildId);
      expect(parent?.session.status).toBe('error');
      expect(parent?.session.error?.code).toBe('USER_STOPPED');
      expect(child?.session.status).toBe('error');
      expect(child?.session.error?.code).toBe('USER_STOPPED');
      expect(grandchild?.session.status).toBe('completed');

      const parentParts = await parentManager.getMessageParts(parentId, 'agents/parent', parentMessageId);
      const parentApproval = parentParts.find((part) => part.id === parentApprovalPartId) as any;
      expect(parentApproval?.state.status).toBe('error');
      expect(parentApproval?.state.error).toBe('Session stopped by user');
      expect(parentApproval?.state.metadata?.resumePayload?.resumeToken).toBe('parent-token');

      const childParts = await childManager.getMessageParts(childId, 'agents/child', childMessageId);
      const childApproval = childParts.find((part) => part.id === childApprovalPartId) as any;
      expect(childApproval?.state.status).toBe('error');
      expect(childApproval?.state.error).toBe('Session stopped by user');
      expect(childApproval?.state.metadata?.resumePayload?.resumeToken).toBe('child-token');

      const children = await parentManager.listChildSessions(parentId);
      expect(children.map((entry) => entry.session.id)).toEqual([childId]);
      const descendants = await parentManager.listDescendantSessions(parentId);
      expect(descendants.map((entry) => ({
        id: entry.session.id,
        parent: entry.session.parentSessionID,
      }))).toEqual([
        { id: childId, parent: parentId },
        { id: grandchildId, parent: childId },
      ]);
    } finally {
      if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = originalXdgDataHome;
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  it('dismisses an already-failed session with dismissEnded instead of rewriting its outcome', async () => {
    const originalXdgDataHome = process.env.XDG_DATA_HOME;
    const projectRoot = await mkdtemp(join(tmpdir(), 'agentuse-stop-dismiss-'));
    process.env.XDG_DATA_HOME = projectRoot;
    try {
      await initStorage(projectRoot);
      const manager = new SessionManager();
      const agent = { id: 'agents/incomplete', name: 'incomplete', isSubAgent: false };
      const sessionId = await manager.createSession({
        agent,
        model: 'demo:test',
        version: 'test',
        config: {},
        project: { root: projectRoot, cwd: projectRoot },
      });
      await manager.setSessionError(sessionId, agent.id, {
        code: 'INCOMPLETE',
        message: 'Agent reported the run incomplete',
      });

      // Automatic stops (no dismissEnded) must never acknowledge the failure.
      const plain = await manager.stopSessionTree(sessionId);
      expect(plain[0]?.stopped).toBe(false);
      expect(plain[0]?.dismissed).toBeUndefined();
      expect((await manager.findSession(sessionId))?.session.dismissedAt).toBeUndefined();

      // Reviewer-initiated stop stamps dismissedAt but keeps the true outcome.
      const dismissed = await manager.stopSessionTree(sessionId, { dismissEnded: true });
      expect(dismissed[0]?.stopped).toBe(false);
      expect(dismissed[0]?.dismissed).toBe(true);
      const after = await manager.findSession(sessionId);
      expect(after?.session.status).toBe('error');
      expect(after?.session.error?.code).toBe('INCOMPLETE');
      expect(after?.session.error?.message).toBe('Agent reported the run incomplete');
      const stamp = after?.session.dismissedAt;
      expect(typeof stamp).toBe('number');

      // The dismissal is idempotent and surfaces on list summaries.
      const again = await manager.stopSessionTree(sessionId, { dismissEnded: true });
      expect(again[0]?.dismissed).toBeUndefined();
      const summaries = await manager.listSessionSummaries();
      expect(summaries.find((row) => row.sessionId === sessionId)?.dismissedAt).toBe(stamp as number);
    } finally {
      if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = originalXdgDataHome;
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  it('does not re-dismiss sessions the reviewer already stopped (USER_STOPPED)', async () => {
    const originalXdgDataHome = process.env.XDG_DATA_HOME;
    const projectRoot = await mkdtemp(join(tmpdir(), 'agentuse-stop-nostamp-'));
    process.env.XDG_DATA_HOME = projectRoot;
    try {
      await initStorage(projectRoot);
      const manager = new SessionManager();
      const sessionId = await manager.createSession({
        agent: { id: 'agents/runner', name: 'runner', isSubAgent: false },
        model: 'demo:test',
        version: 'test',
        config: {},
        project: { root: projectRoot, cwd: projectRoot },
      });

      // First stop kills the running session (USER_STOPPED); the CLI then runs
      // a second local pass after a daemon-handled stop — it must not stamp
      // dismissedAt on a run the reviewer just stopped on purpose.
      await manager.stopSessionTree(sessionId, { dismissEnded: true });
      const second = await manager.stopSessionTree(sessionId, { dismissEnded: true });
      expect(second[0]?.stopped).toBe(false);
      expect(second[0]?.dismissed).toBeUndefined();
      expect((await manager.findSession(sessionId))?.session.dismissedAt).toBeUndefined();
    } finally {
      if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = originalXdgDataHome;
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('reading nested subagent sessions from a fresh manager', () => {
  // The serve worker answers session-view requests with a brand-new
  // SessionManager (no parentPath). Subagent sessions live nested under
  // `{parent}/subagent/...`, so the reader must resolve the real directory
  // rather than the computed top-level path. Regression for the subagent
  // session view rendering "No session events yet" while it was running.
  it('returns messages and parts for a subagent session', async () => {
    const originalXdgDataHome = process.env.XDG_DATA_HOME;
    const projectRoot = await mkdtemp(join(tmpdir(), 'agentuse-nested-read-'));
    process.env.XDG_DATA_HOME = projectRoot;
    try {
      await initStorage(projectRoot);
      const base = {
        model: 'demo:test',
        version: 'test',
        config: {},
        project: { root: projectRoot, cwd: projectRoot },
      };
      const assistant = {
        system: [],
        modelID: 'demo:test',
        providerID: 'demo',
        mode: 'build',
        path: { cwd: projectRoot, root: projectRoot },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      };

      const parentManager = new SessionManager();
      const parentId = await parentManager.createSession({
        ...base,
        agent: { id: 'agents/parent', name: 'parent', isSubAgent: false },
      });

      const childManager = new SessionManager();
      childManager.setParentPath(parentManager.getFullPath()!);
      const childId = await childManager.createSession({
        ...base,
        parentSessionID: parentId,
        agent: { id: 'agents/child', name: 'child', isSubAgent: true },
      });
      const childMessageId = await childManager.createMessage(childId, 'agents/child', {
        user: { prompt: { task: 'child task' } },
        assistant,
      });
      await childManager.addPart(childId, 'agents/child', childMessageId, {
        type: 'text',
        text: 'working on it',
        time: { start: Date.now(), end: Date.now() },
      } as any);

      // A top-level orphan (no parentPath set → written outside the parent's
      // subagent dir, the shape a since-fixed pre-2026-06-05 resume bug produced).
      // listChildSessions reads only the nested subagent dir now, so it must NOT
      // surface this orphan: the per-poll full-project scan that used to find it
      // was removed.
      const orphanChildManager = new SessionManager();
      await orphanChildManager.createSession({
        ...base,
        parentSessionID: parentId,
        agent: { id: 'agents/orphan-child', name: 'orphan child', isSubAgent: true },
      });

      // Fresh reader with no parentPath — mirrors the serve worker.
      const reader = new SessionManager();
      const parent = await reader.findSession(parentId);
      expect(parent?.session.id).toBe(parentId);
      expect(reader.getFullPath()).toBe(parentManager.getFullPath());

      const children = await reader.listChildSessions(parentId, parent!.path);
      expect(children.map((entry) => entry.session.id)).toEqual([childId]);

      const found = await reader.findSession(childId);
      expect(found?.session.id).toBe(childId);

      const messages = await reader.getSessionMessages(childId, found!.agentId);
      expect(messages.map((message) => message.id)).toEqual([childMessageId]);

      const parts = await reader.getMessageParts(childId, found!.agentId, childMessageId);
      const text = parts.find((part) => part.type === 'text') as any;
      expect(text?.text).toBe('working on it');

      const primary = await reader.getPrimaryMessage(childId, found!.agentId);
      expect(primary?.id).toBe(childMessageId);

      await reader.setSessionCompleted(childId, found!.agentId);
      const updated = await reader.findSession(childId);
      expect(updated?.session.status).toBe('completed');
    } finally {
      if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = originalXdgDataHome;
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  // getSessionMessages walks the session dir recursively; a parent's own message
  // list must not include a nested subagent's message, or the token usage
  // aggregated from those messages would count the subagent's tokens against the
  // parent.
  it('scopes getSessionMessages to a session own messages (no nested subagent leak)', async () => {
    const originalXdgDataHome = process.env.XDG_DATA_HOME;
    const projectRoot = await mkdtemp(join(tmpdir(), 'agentuse-msg-scope-'));
    process.env.XDG_DATA_HOME = projectRoot;
    try {
      await initStorage(projectRoot);
      const base = {
        model: 'demo:test',
        version: 'test',
        config: {},
        project: { root: projectRoot, cwd: projectRoot },
      };
      const assistant = {
        system: [],
        modelID: 'demo:test',
        providerID: 'demo',
        mode: 'build',
        path: { cwd: projectRoot, root: projectRoot },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      };

      const parentManager = new SessionManager();
      const parentId = await parentManager.createSession({
        ...base,
        agent: { id: 'agents/parent', name: 'parent', isSubAgent: false },
      });
      const parentMsgId = await parentManager.createMessage(parentId, 'agents/parent', {
        user: { prompt: { task: 'parent task' } },
        assistant,
      });

      const childManager = new SessionManager();
      childManager.setParentPath(parentManager.getFullPath()!);
      const childId = await childManager.createSession({
        ...base,
        parentSessionID: parentId,
        agent: { id: 'agents/child', name: 'child', isSubAgent: true },
      });
      const childMsgId = await childManager.createMessage(childId, 'agents/child', {
        user: { prompt: { task: 'child task' } },
        assistant,
      });

      const reader = new SessionManager();
      const parent = await reader.findSession(parentId);
      const parentMessages = await reader.getSessionMessages(parentId, parent!.agentId);
      expect(parentMessages.map((m) => m.id)).toEqual([parentMsgId]);

      const child = await reader.findSession(childId);
      const childMessages = await reader.getSessionMessages(childId, child!.agentId);
      expect(childMessages.map((m) => m.id)).toEqual([childMsgId]);
    } finally {
      if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = originalXdgDataHome;
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});
