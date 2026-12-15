import { activeDuration } from '../../../../session/timing';
import { failureLabel } from '../../../../session/failure-label';
import type { ComponentChildren } from 'preact';
import { ListFilter, Plus, Search, Star } from 'lucide-preact';
import { useLocation } from 'preact-iso';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ApprovalRow, SessionRow, SessionSort, SessionsPayload } from '../lib/api';
import { fetchSessions, fetchAgents, fetchApprovals, runAgentDetached, postSessionStop } from '../lib/api';
import { approvedStreak, GATE_TRUST_STREAK } from '../lib/approval-stats';
import { agentDetailHref } from '../lib/links';
import { useFetch } from '../hooks/use-fetch';
import { useFollowing } from '../hooks/use-following';
import { useElementWidth } from '../hooks/use-element-width';
import { useSessionsStream } from '../hooks/use-sessions-stream';
import { useTitle } from '../hooks/use-title';
import { Loading } from '../components/loading';
import { PushBell } from '../components/push-bell';
import { useIsPhone } from '../hooks/use-is-phone';
import { openAgentPalette } from '../components/agent-palette';
import { AgentAvatar, Card, CtaButton, FilterSheet, PageHead, PageTabs, PageWell, StatusPill, type PageTab, type Tone } from '../components/page-chrome';
import { DashboardSelect, type DashboardSelectOption } from '../components/dashboard-select';
import { AgentFilterSelect } from '../components/agent-filter-select';
import { LogContent } from '../components/content';
import { ResultChips, isUnseenResultsRow } from '../components/session-results';
import { writeClipboardText } from '../lib/clipboard';
import { formatApprovalTime, errorText, displayStatusLabel, humanizeMetric, formatElapsedShort } from '../lib/format';
import { pageTitle } from '../lib/brand';
import { term } from '../lib/terms';
import { isExecutingSessionStatus, isIncompleteOutcome, isLiveSessionStatus } from '../../../../session/status';
import { InlineError } from '../components/error-banner';
import { BusyButton } from '../components/busy-button';

/** Time windows offered as the list's segmented control. */
const WINDOWS = ['24h', '7d', '30d', 'all'];
/** Windows the URL accepts but the segmented control does not show. */
const EXTRA_WINDOWS = ['1h', '6h', '90d'];
const WINDOW_LABELS: Record<string, string> = {
  '1h': 'Last hour',
  '6h': 'Last 6 hours',
  '24h': 'Last 24 hours',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
  all: 'All time',
};
const TRIGGER_OPTIONS: DashboardSelectOption[] = [
  { value: '', label: 'Any trigger' },
  ...['manual', 'scheduled', 'slack', 'api'].map((value) => ({ value, label: value })),
];
const SORTS: DashboardSelectOption[] = [
  { value: '', label: 'Recently updated', description: 'Most recently active first' },
  { value: 'created', label: 'Newest started', description: 'Newest start first' },
];
const MOCK_OPTIONS: DashboardSelectOption[] = [
  { value: '', label: 'Hidden' },
  { value: 'include', label: 'Shown' },
  { value: 'only', label: 'Only mock runs' },
];
/* Two panes need a reader wide enough to read a paragraph in. Below this much
   room the reader takes the whole page instead (?open=). Measured on the page's
   own card, not the viewport: the rail is resizable, and in the Mac app a side
   pane can take 40% of the window, so the viewport says nothing about the room
   this page actually has. */
const TWO_PANE_MIN_WIDTH = 900;

const PHONE_STATUS_TABS: ReadonlySet<string> = new Set(['all', 'running', 'suspended']);

export function rowKey(row: Pick<SessionRow, 'project' | 'sessionId'>): string {
  return `${row.project}:${row.sessionId}`;
}

/** Rows loaded past the live first page, and the first-page cursor they
 *  continue from. When that cursor moves (a row entered or left the head), the
 *  rows are reloaded from the new one so none fall between head and tail. */
export interface SessionTail {
  from: string;
  rows: SessionRow[];
  cursor?: string;
}

/** The largest page the server returns (LIST_PAGE_MAX_LIMIT in session-lists). */
const SESSION_PAGE_MAX = 100;

/** The time a row sorts, groups, and is labelled by under each order. */
export function sessionSortTime(row: Pick<SessionRow, 'createdAt' | 'updatedAt'>, sort: SessionSort | undefined): number {
  return sort === 'created' ? row.createdAt : row.updatedAt;
}

/** Load `want` rows following `from`, in as few pages as the server allows. */
export async function loadSessionTail(
  fetchPage: (cursor: string, limit: number) => Promise<Pick<SessionsPayload, 'sessions' | 'nextCursor'>>,
  from: string,
  want: number,
): Promise<SessionTail> {
  const rows: SessionRow[] = [];
  let cursor: string | undefined = from;
  while (cursor && rows.length < want) {
    const page = await fetchPage(cursor, Math.min(SESSION_PAGE_MAX, want - rows.length));
    rows.push(...page.sessions);
    cursor = page.nextCursor;
  }
  return { from, rows, ...(cursor && { cursor }) };
}

export function sessionHref(row: Pick<SessionRow, 'project' | 'sessionId'>): string {
  return `/sessions/${encodeURIComponent(row.sessionId)}?project=${encodeURIComponent(row.project)}`;
}

export function isRunningRow(row: Pick<SessionRow, 'status' | 'subagentActive'>): boolean {
  return isExecutingSessionStatus(row.status) || row.subagentActive === true;
}

/** The six dots the list uses. A run the agent declared incomplete gets its
 *  own dot: it did not crash, it stopped short and wants a human — a skim
 *  should tell the two apart. Everything else reads as an ordinary finished
 *  run. */
export function statusDot(
  row: Pick<SessionRow, 'status' | 'outcome' | 'subagentActive' | 'errorCode' | 'errorCause'>
): 'running' | 'waiting' | 'failed' | 'incomplete' | 'idle' | 'done' {
  if (isRunningRow(row)) return 'running';
  if (isLiveSessionStatus(row.status)) return 'waiting';
  if (isIncompleteOutcome(row.status, row.errorCode, row.errorCause)) return 'incomplete';
  if (row.status === 'error') return 'failed';
  if (row.status === 'completed' && row.outcome === 'idle') return 'idle';
  return 'done';
}

/** Reviewed and waved off: stamped `dismissedAt` by Home's ✕, the session
 *  page's Discard, or this list's own. Kept as a helper because the reader and
 *  the row must agree, and because a just-discarded run is dismissed here
 *  before the next list snapshot carries the stamp. */
export function isDismissedRow(
  row: Pick<SessionRow, 'dismissedAt'>,
  justDismissed?: ReadonlySet<string> | undefined,
  key?: string | undefined
): boolean {
  if (row.dismissedAt !== undefined) return true;
  return Boolean(justDismissed && key && justDismissed.has(key));
}

/** Can a run under this status filter be dismissed at all? Only a run that
 *  ended badly is ever waved off, so hiding dismissed runs is meaningless in
 *  the Running and Done views. */
export function hasDismissals(statusFilter: string): boolean {
  return statusFilter === '' || statusFilter === 'error' || statusFilter === 'incomplete';
}

/** A run the reviewer can wave off: it ended badly, nothing has waved it off
 *  yet, and it was not the reviewer who stopped it (those never ask again).
 *  Mirrors the session page's own Discard rule. */
export function isDiscardableRow(row: Pick<SessionRow, 'status' | 'errorCode' | 'dismissedAt'>): boolean {
  return row.status === 'error' && row.errorCode !== 'USER_STOPPED' && row.dismissedAt === undefined;
}

export function displayName(row: SessionRow): string {
  const revision = row.purpose?.kind === 'agent-revision' ? row.purpose : undefined;
  return revision ? `Revising ${revision.targetAgentName}` : row.agent.name || row.agent.id;
}

/** The short identity badge for AgentUse-owned authoring sessions. Both the
 *  legacy single-agent revision flow and its changeset successor are revisions
 *  from the session list's point of view. */
export function sessionPurposeLabel(
  row: Pick<SessionRow, 'purpose'>
): 'create agent' | 'revise agent' | undefined {
  if (!row.purpose) return undefined;
  return row.purpose.kind === 'changeset' && row.purpose.mode === 'create'
    ? 'create agent'
    : 'revise agent';
}

/**
 * A session's persisted filePath is diagnostic identity, not a capability: it
 * may point at an AgentUse-owned, one-off workflow outside the served scope.
 * Only a daemon-stamped runPath names a loaded project agent that /api/run is
 * allowed to execute. Internal workflow sessions are never repeatable as if
 * they were ordinary agents, even if a future payload accidentally stamps one.
 */
export function sessionRepeatRunPath(
  row: Pick<SessionRow, 'agent' | 'purpose'>
): string | undefined {
  return row.purpose ? undefined : row.agent.runPath;
}

const STATUS_ECHO = /^(?:\p{Extended_Pictographic}️?\s*)*(?:complete|completed|done)\s*[:\-–—]\s*/iu;

/** Drops leading "✅ Complete:" labels, however many are stacked. An idle
 *  run keeps its "💤 Idle:" line: that is how the list says nothing was due. */
function stripStatusEcho(line: string): string {
  let rest = line;
  for (let match = STATUS_ECHO.exec(rest); match && match[0].length > 0; match = STATUS_ECHO.exec(rest)) {
    rest = rest.slice(match[0].length);
  }
  return rest.trim();
}

/** A finished run shows this many lines of its output in the list. */
const PREVIEW_LINES = 2;

/**
 * The lines under an agent name: what the run actually said, up to `maxLines`
 * of substance joined by newlines, so a reader can tell what a run delivered
 * without opening it. Markdown is stripped rather than rendered, because a
 * list row has no room for structure and a stray `**` reads as noise.
 */
export function outputPreview(value: string | undefined, maxLines = 1): string {
  if (!value) return '';
  let heading = '';
  const lines: string[] = [];
  for (const raw of value.split(/\r?\n/)) {
    const isHeading = /^\s*#{1,6}\s/.test(raw);
    const line = raw
      .replace(/^\s*[#>]+\s*/, '')
      .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')
      .replace(/^\s*\|/, '')
      .replace(/`{1,3}([^`]*)`{1,3}/g, '$1')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/(\*\*|__|\*|_|~~)/g, '')
      .trim();
    if (!line || /^[-=|:\s]+$/.test(line)) continue;
    // A heading is usually the run's own label ("Inbox triage"), which the agent
    // name already says. Prefer the first line of substance, and fall back to
    // the heading only when the output is nothing but headings.
    if (isHeading) {
      if (!heading) heading = line;
      continue;
    }
    // "✅ Complete: ✅ Complete: …" repeats the status the row already shows,
    // and pushes what the run actually did off the end of the preview.
    const said = lines.length === 0 ? stripStatusEcho(line) : line;
    if (!said) continue;
    lines.push(said);
    if (lines.length >= maxLines) break;
  }
  return lines.length > 0 ? lines.join('\n') : heading;
}

function clockTime(value: number): string {
  return new Date(value).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function dayKey(value: number): string {
  const date = new Date(value);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

export function dayLabel(value: number, now: number = Date.now()): string {
  const today = new Date(now);
  const yesterday = new Date(now - 86_400_000);
  if (dayKey(value) === dayKey(today.getTime())) return 'Today';
  if (dayKey(value) === dayKey(yesterday.getTime())) return 'Yesterday';
  return new Date(value).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

/** Wraps every case-insensitive hit on `query` in <mark>, so a search result
 *  shows *why* it matched instead of leaving the reader to find the word. */
export function Highlight(props: { text: string; query: string }): ComponentChildren {
  const query = props.query.trim();
  if (!query) return props.text;
  const lower = props.text.toLowerCase();
  const needle = query.toLowerCase();
  const parts: ComponentChildren[] = [];
  let cursor = 0;
  for (;;) {
    const at = lower.indexOf(needle, cursor);
    if (at === -1) break;
    if (at > cursor) parts.push(props.text.slice(cursor, at));
    parts.push(<mark>{props.text.slice(at, at + needle.length)}</mark>);
    cursor = at + needle.length;
  }
  if (parts.length === 0) return props.text;
  if (cursor < props.text.length) parts.push(props.text.slice(cursor));
  return <>{parts}</>;
}

/** The status a run carries in the list and the reader: one word and its icon.
 *  Only a run waiting on you is amber; an incomplete run stopped short and has
 *  its own dashed ring, and an idle one had nothing to do, so it reads quiet. */
export function runStatusPill(
  row: Pick<SessionRow, 'status' | 'outcome' | 'subagentActive' | 'errorCode' | 'errorCause'>
): { tone: Tone; label: string } {
  const dot = statusDot(row);
  switch (dot) {
    case 'running': return { tone: 'running', label: row.subagentActive ? 'Running · subagent' : 'Running' };
    case 'waiting': return { tone: 'waiting', label: 'Waiting on you' };
    case 'incomplete': return { tone: 'incomplete', label: 'Incomplete' };
    case 'idle': return { tone: 'neutral', label: 'Idle' };
    case 'done': return { tone: 'done', label: 'Done' };
    case 'failed': {
      const word = displayStatusLabel(row.status, row.errorCode, row.errorCause);
      return { tone: 'failed', label: word === 'error' ? 'Failed' : word.charAt(0).toUpperCase() + word.slice(1) };
    }
  }
}

/** A run's short handle: the tail of its id, which is the part that differs
 *  between runs started close together. */
export function shortRunId(sessionId: string): string {
  return `#${sessionId.slice(-6)}`;
}

/**
 * One run, one line: its status icon, the agent's name, what the run produced,
 * and when. A phone swaps the output line for the run's handle and project.
 */
export function SessionListItem(props: {
  row: SessionRow;
  selected: boolean;
  query: string;
  href: string;
  now?: number | undefined;
  dismissed?: boolean | undefined;
  sort?: SessionSort | undefined;
  onSelect?: ((event: MouseEvent) => void) | undefined;
  /** The run passed an approval gate that a person approved. */
  approved?: boolean | undefined;
}) {
  const { row, selected, query } = props;
  const time = sessionSortTime(row, props.sort);
  const dismissed = props.dismissed ?? isDismissedRow(row);
  const dot = statusDot(row);
  const running = dot === 'running';
  const name = displayName(row);
  const failed = row.status === 'error';
  const incomplete = dot === 'incomplete';
  const purposeLabel = sessionPurposeLabel(row);
  const now = props.now ?? Date.now();
  const pill = runStatusPill(row);

  let line: ComponentChildren = null;
  let lineClass = 'it-line';
  if (running) {
    lineClass = 'it-line live';
    const activeMs = activeDuration(row.timing, now);
    line = activeMs === null ? 'Working' : `Working · ${formatElapsedShort(activeMs)} active`;
  } else if (failed) {
    // The pill already names the state, so the line carries what a reader acts
    // on: a crash's code and message, an incomplete run's reason in amber.
    lineClass = incomplete ? 'it-line warn' : 'it-line err';
    const detail = errorText(row.errorMessage);
    const code = incomplete ? undefined : (failureLabel(row.errorCause) ?? row.errorCode);
    line = [code, detail].filter(Boolean).join(' · ') || displayStatusLabel(row.status, row.errorCode, row.errorCause);
  } else if (dot !== 'waiting') {
    const preview = outputPreview(row.finalResponse, PREVIEW_LINES);
    line = preview
      ? <Highlight text={preview} query={query} />
      : 'No final output.';
    lineClass = preview ? 'it-line is-preview' : 'it-line is-empty';
  }

  return (
    <a
      class={`sessions-row${selected ? ' is-selected' : ''}${dismissed ? ' is-dismissed' : ''}`}
      href={props.href}
      aria-current={selected ? 'true' : undefined}
      data-session-item={rowKey(row)}
      onClick={props.onSelect}
    >
      <StatusPill tone={pill.tone} title={pill.label}>{pill.label}</StatusPill>
      <span class="sessions-row-body">
        <span class="it-agent">
          <span class="it-agent-name"><Highlight text={name} query={query} /></span>
          {purposeLabel && <span class="chip internal">{purposeLabel}</span>}
          {/* A gated result and an ungated one sit in the same list; this says
              which one a person signed off before it went out. */}
          {props.approved && <span class="it-approved" title="This run passed an approval gate you approved">✓ approved</span>}
          {/* Says why the row is dimmed. A failure that has been waved off is
              still a failure, so it keeps its colour and loses its urgency. */}
          {dismissed && <span class="it-dismissed">dismissed</span>}
        </span>
        <span class="sessions-row-meta" title={row.sessionId}>{shortRunId(row.sessionId)} · {row.project}</span>
        {line !== null && <span class={lineClass}>{line}</span>}
        {row.results && row.results.length > 0 && (
          <ResultChips results={row.results} unseen={isUnseenResultsRow(row)} />
        )}
      </span>
      <span class="it-time" title={`${props.sort === 'created' ? 'Started' : 'Updated'} ${formatApprovalTime(time)}`}>
        {running ? 'now' : clockTime(time)}
      </span>
    </a>
  );
}

/** The reader pane: the whole final output, plus the three things a reader does
 *  with it (copy it, run the agent again, open the full session). */
export function SessionReader(props: {
  row: SessionRow;
  newer?: SessionRow | undefined;
  older?: SessionRow | undefined;
  onNavigate?: (row: SessionRow) => void;
  showKeyHints?: boolean;
  copySignal?: number | undefined;
  /** Phone reader: the same three actions, in labels that fit one row. */
  compact?: boolean | undefined;
  dismissed?: boolean | undefined;
  /** Waves the run off without leaving the list. Absent = no Discard button. */
  onDiscard?: ((row: SessionRow) => Promise<void>) | undefined;
  /** The run passed an approval gate that a person approved. */
  approved?: boolean | undefined;
  /** This agent's newest gates approved as asked, in a row. */
  approvedStreak?: number | undefined;
}) {
  const { row } = props;
  const location = useLocation();
  const [copied, setCopied] = useState(false);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const [discardError, setDiscardError] = useState<string | null>(null);
  const dismissed = props.dismissed ?? isDismissedRow(row);
  const discardable = Boolean(props.onDiscard) && !dismissed && isDiscardableRow(row);
  const live = isRunningRow(row) || isLiveSessionStatus(row.status);
  const status = row.status === 'completed' && row.outcome === 'idle'
    ? 'idle'
    : displayStatusLabel(row.status, row.errorCode, row.errorCause);
  const statusText = row.subagentActive ? 'running · subagent' : status;
  const purposeLabel = sessionPurposeLabel(row);
  const repeatRunPath = sessionRepeatRunPath(row);
  // An agent run (not an internal job) can be followed from its own output.
  const following = useFollowing();
  const followTarget = repeatRunPath ? { projectId: row.project, path: repeatRunPath } : undefined;
  const followed = followTarget ? following.isFollowing(followTarget) : false;
  const changesetHref = row.purpose?.kind === 'changeset' ? row.purpose.href : undefined;

  const copy = useCallback(() => {
    if (!row.finalResponse) return;
    void writeClipboardText(row.finalResponse).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    });
  }, [row.finalResponse]);

  // `c` is handled by the page's one keydown listener; it nudges this counter
  // rather than reaching into the pane, so the shortcut and the button run the
  // exact same copy.
  const signal = props.copySignal ?? 0;
  const lastSignal = useRef(signal);
  useEffect(() => {
    if (signal !== lastSignal.current) {
      lastSignal.current = signal;
      copy();
    }
  }, [signal, copy]);

  useEffect(() => { setCopied(false); setRunError(null); setDiscardError(null); setDiscarding(false); }, [rowKey(row)]);

  const discard = async () => {
    if (discarding || !props.onDiscard) return;
    setDiscarding(true);
    setDiscardError(null);
    try {
      await props.onDiscard(row);
    } catch (err) {
      setDiscardError((err as Error).message);
    } finally {
      setDiscarding(false);
    }
  };

  const runAgain = async () => {
    if (running || !repeatRunPath) return;
    setRunning(true);
    setRunError(null);
    try {
      const res = await runAgentDetached(repeatRunPath, row.project);
      const params = new URLSearchParams({ pending: '1', project: row.project });
      if (res.token) params.set('token', res.token);
      location.route(`/sessions/${encodeURIComponent(res.sessionId)}?${params.toString()}`);
    } catch (err) {
      setRunError((err as Error).message);
      setRunning(false);
    }
  };

  const activeMs = activeDuration(row.timing);
  const pill = runStatusPill(row);

  return (
    <section class="ui-card sessions-reader" aria-label={`${displayName(row)} output`}>
      <header class="sessions-reader-head">
        <AgentAvatar name={displayName(row)} size="lg" />
        <div class="sessions-reader-identity">
          <h2 class="sessions-reader-title">{displayName(row)}</h2>
          <p class="sessions-reader-meta">
            <span title={row.sessionId}>{shortRunId(row.sessionId)}</span>
            <span>{row.project}</span>
            <span>{row.trigger}</span>
          </p>
          <p class="sessions-reader-meta">
            <span>{formatApprovalTime(row.createdAt)}</span>
            <span>{activeMs === null ? 'active time unavailable' : `${formatElapsedShort(activeMs)} active`}</span>
          </p>
          {(dismissed || purposeLabel || props.approved) && (
            <p class="sessions-reader-chips">
              {dismissed && <span class="chip dismissed" title="Reviewed and waved off: it no longer asks for attention on Home">dismissed</span>}
              {purposeLabel && <span class="chip internal">{purposeLabel}</span>}
              {props.approved && <span class="chip status approved">approved by you</span>}
            </p>
          )}
        </div>
        <StatusPill tone={pill.tone} title={statusText}>{pill.label}</StatusPill>
        {followTarget && (
          <button
            type="button"
            class={`ui-btn is-small sessions-follow${followed ? ' is-on' : ''}`}
            aria-pressed={followed}
            title={followed ? 'Stop following: its runs leave the Following list' : 'Follow: its runs show in the Following list'}
            onClick={() => void following.toggle(followTarget)}
          >
            <Star aria-hidden="true" strokeWidth={1.8} fill={followed ? 'currentColor' : 'none'} />
            {followed ? 'Following' : 'Follow'}
          </button>
        )}
      </header>
      {/* The gate was the only place this agent's results got seen. Once it has
          been approved as asked often enough, say it could run without one:
          its results keep landing in this list either way. */}
      {props.approved && followTarget && (props.approvedStreak ?? 0) >= GATE_TRUST_STREAK && (
        <div class="gate-trust" role="note">
          <span>You approved this agent's last {props.approvedStreak} gates without changes. It could run without the gate; its results still show up here.</span>
          <a class="ui-btn is-small" href={agentDetailHref(followTarget.projectId, followTarget.path)}>Open agent</a>
        </div>
      )}
      {runError && <InlineError>Could not start a run: {runError}</InlineError>}
      {discardError && <InlineError>Could not discard this run: {discardError}</InlineError>}
      <div class="out">
        <div class="out-label">
          {live ? 'Latest output' : 'Final output'}
          {live && <span class="out-live"><span class="out-live-dot" aria-hidden="true" />live</span>}
        </div>
        {row.errorMessage && <p class={`out-error${pill.tone === 'incomplete' ? ' is-note' : ''}`}>{errorText(row.errorMessage)}</p>}
        {row.finalResponse
          ? <LogContent value={row.finalResponse} forceMarkdown />
          : (
            <p class="out-empty">
              {live
                ? 'The agent is still working. Its output will appear here.'
                : 'This run ended without a final output.'}
              {' '}<a class="ui-link" href={sessionHref(row)}>Open the full session</a>
            </p>
          )}
      </div>
      <footer class="sessions-reader-foot">
        <button
          type="button"
          class="ui-btn"
          onClick={copy}
          disabled={!row.finalResponse}
          title={row.finalResponse ? 'Copy the final output as Markdown' : 'This run produced no final output'}
        >{copied ? 'Copied' : props.compact ? 'Copy' : 'Copy output'}</button>
        {repeatRunPath && (
          <BusyButton
            busy={running}
            class="ui-btn"
            label="Run again"
            busyLabel="Starting…"
            onClick={() => void runAgain()}
          />
        )}
        {changesetHref && <a class="ui-btn" href={changesetHref}>Review changes</a>}
        {discardable && (
          <BusyButton
            busy={discarding}
            class="ui-btn"
            label="Discard"
            busyLabel="Discarding…"
            title="Discard: mark this run reviewed so it stops asking for attention on Home (its status is kept)"
            onClick={() => void discard()}
          />
        )}
        <a class="ui-btn is-spot sessions-open" href={sessionHref(row)}>{props.compact ? 'Session' : 'Full session'}</a>
      </footer>
      <nav class="prevnext" aria-label="Neighbouring runs">
        {/* Buttons, not links: the SPA router routes every same-origin anchor
            click at the document level (it never checks defaultPrevented), so
            an <a> here would open the full session page instead of moving
            the reader to the neighbouring run. */}
        {props.newer
          ? <button type="button" class="prevnext-step" onClick={() => props.onNavigate?.(props.newer!)}>← Newer: {displayName(props.newer)}</button>
          : <span class="prevnext-end">Newest run</span>}
        <span class="prevnext-gap" />
        {props.older
          ? <button type="button" class="prevnext-step" onClick={() => props.onNavigate?.(props.older!)}>Older: {displayName(props.older)} →</button>
          : <span class="prevnext-end">Oldest loaded run</span>}
        {props.showKeyHints && <span class="prevnext-keys"><kbd>j</kbd>/<kbd>k</kbd></span>}
      </nav>
    </section>
  );
}

export default function SessionsList() {
  const location = useLocation();
  const q = location.query;
  const statusFilter = q.status || '';
  const triageFilter = q.triage || '';
  const triggerFilter = q.trigger || '';
  const agentFilter = q.agent || undefined;
  // Two projects can hold an agent of the same name, so a link to one agent's
  // runs names its project. Picking another agent drops it.
  const projectFilter = agentFilter ? q.project || undefined : undefined;
  const approvalFilter = q.approval || undefined;
  const mockFilter = q.mock === 'include' || q.mock === 'only' ? q.mock : '';
  const mockParam: 'include' | 'only' | undefined = mockFilter === '' ? undefined : mockFilter;
  const searchParam = q.q || '';
  const openParam = q.open || '';
  // ?metric= (a Home results tile) and ?results=unseen (Home's "results you
  // haven't opened") narrow the list to runs that recorded results.
  const metricFilter = (q.metric || '').trim() || undefined;
  const resultsFilter: 'unseen' | undefined = q.results === 'unseen' ? 'unseen' : undefined;
  const sortParam: SessionSort | undefined = q.sort === 'created' ? 'created' : undefined;

  // Following is the default scope once the person follows anyone: the list
  // is for reading what the agents they care about delivered. ?who=all widens
  // it, and naming one agent (?agent=) always shows that agent, followed or not.
  const following = useFollowing();
  const followedCount = following.keys.length;
  const followingOn = !agentFilter && q.who !== 'all' && followedCount > 0;

  // 7d, not 24h: this page is opened to find a run someone remembers, and most
  // of those are older than today. An agent/approval filter widens further,
  // because a single agent often has not run at all this week. A results view
  // widens the same way: the point is to catch what was missed, however old.
  const defaultWin = agentFilter || approvalFilter || metricFilter || resultsFilter ? '30d' : '7d';
  const win = q.window || defaultWin;

  useTitle(pageTitle('Sessions'));
  // The viewport less the rail and its gutter is what the shell gives the page;
  // the estimate only has to pick the right side of the threshold on frame one.
  const [pageRef, pageWidth] = useElementWidth((typeof window === 'undefined' ? 1440 : window.innerWidth) - 88);
  const narrow = pageWidth < TWO_PANE_MIN_WIDTH;
  const isPhone = useIsPhone();

  // The input is local so typing stays instant; the URL (and therefore the
  // query the server runs) catches up on a short debounce.
  const [searchText, setSearchText] = useState(searchParam);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => { setSearchText(searchParam); }, [searchParam]);

  // Triage lives in the top row now, not behind More, so it never counts as an
  // advanced filter: doing so would badge "More filters" and spring the panel
  // open every time the chip is used.
  const hideDismissed = triageFilter === 'undismissed';
  const onlyDismissed = triageFilter === 'dismissed';
  const advancedFilterCount = [triggerFilter !== '', mockFilter !== ''].filter(Boolean).length;
  const [advancedOpen, setAdvancedOpen] = useState(advancedFilterCount > 0);
  useEffect(() => { if (advancedFilterCount > 0) setAdvancedOpen(true); }, [advancedFilterCount]);

  const activeCount = [
    win !== defaultWin,
    statusFilter !== '',
    triageFilter !== '',
    triggerFilter !== '',
    mockFilter !== '',
    searchParam !== '',
    Boolean(agentFilter),
    Boolean(approvalFilter),
    Boolean(metricFilter),
    Boolean(resultsFilter),
  ].filter(Boolean).length;

  const key = `sessions:${followingOn ? 'following' : 'all'}:${win}:${statusFilter}:${triageFilter}:${triggerFilter}:${mockFilter}:${agentFilter ?? ''}:${projectFilter ?? ''}:${approvalFilter ?? ''}:${searchParam}:${metricFilter ?? ''}:${resultsFilter ?? ''}:${sortParam ?? ''}`;
  const [streamData, setStreamData] = useState<SessionsPayload | null>(null);
  const [streamError, setStreamError] = useState<Error | null>(null);
  const [streamFallback, setStreamFallback] = useState(false);
  const [tail, setTail] = useState<SessionTail | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [rebuildingTail, setRebuildingTail] = useState(false);
  const keyRef = useRef(key);
  keyRef.current = key;

  useEffect(() => {
    setStreamData(null);
    setStreamError(null);
    setStreamFallback(false);
    setTail(null);
  }, [key]);

  const query = {
    window: win,
    status: statusFilter || undefined,
    triage: triageFilter || undefined,
    trigger: triggerFilter || undefined,
    agent: agentFilter,
    project: projectFilter,
    following: followingOn ? '1' as const : undefined,
    approval: approvalFilter,
    q: searchParam || undefined,
    limit: 50,
    detail: 'feed' as const,
    mock: mockParam,
    metric: metricFilter,
    results: resultsFilter,
    sort: sortParam,
  };

  // Wait for the followed list, so the first load is already the right scope
  // rather than every agent's runs followed by a jump to the narrower list.
  const scopeReady = following.loaded;
  const fetched = useFetch(key, () => fetchSessions(query), { enabled: scopeReady, ...(streamFallback && { refreshMs: 10_000 }) });

  useEffect(() => {
    if (streamFallback) fetched.refetch();
  }, [streamFallback, fetched.refetch]);

  useSessionsStream({
    ...query,
    enabled: scopeReady && !streamFallback,
    onData: (payload) => { setStreamData(payload); setStreamError(null); },
    onError: setStreamError,
    onFallback: () => setStreamFallback(true),
  });

  const resolvedData = streamFallback ? (fetched.data ?? streamData) : (streamData ?? fetched.data);
  const resolvedError = fetched.error ?? (!resolvedData ? streamError : null);
  const resolvedLoading = fetched.loading && !resolvedData;

  const agentsFetch = useFetch('sessions-agent-options', () => fetchAgents(), { enabled: resolvedData !== null });

  // Which runs a person approved at a gate, and how many of each agent's
  // newest gates were approved as asked. Thirty days of decisions is one small
  // request, and covers every window the list opens with.
  const approvalsFetch = useFetch('sessions-approvals', () => fetchApprovals({ days: '30' }), { enabled: resolvedData !== null, refreshMs: 60_000 });
  const approvalIndex = useMemo(() => {
    const approved = new Set<string>();
    const byAgent = new Map<string, ApprovalRow[]>();
    const buckets = approvalsFetch.data?.buckets;
    for (const row of [...(buckets?.completed ?? []), ...(buckets?.expired ?? [])]) {
      if (row.status === 'approved') approved.add(`${row.project}:${row.sessionId}`);
      if (!row.agentFilePath) continue;
      const key = `${row.project}:${row.agentFilePath}`;
      byAgent.set(key, [...(byAgent.get(key) ?? []), row]);
    }
    const streaks = new Map<string, number>();
    for (const [key, rows] of byAgent) streaks.set(key, approvedStreak(rows));
    return { approved, streaks };
  }, [approvalsFetch.data]);
  const isApproved = (row: SessionRow) => approvalIndex.approved.has(`${row.project}:${row.sessionId}`);
  const streakFor = (row: SessionRow) => row.agent.filePath ? approvalIndex.streaks.get(`${row.project}:${row.agent.filePath}`) : undefined;
  const agentOptions = useMemo(() => {
    const byId = new Map<string, string>();
    for (const a of agentsFetch.data?.agents ?? []) {
      const id = a.path.replace(/\.agentuse$/, '');
      if (!byId.has(id)) byId.set(id, a.name);
    }
    return [...byId.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [agentsFetch.data]);

  const seen = new Set<string>();
  // The first page is live; the rows past it were loaded after its last row.
  // When new activity moves that boundary, reload the same number of rows
  // after the new one, one reload at a time. Without this, the row pushed out
  // of the first page belongs to neither part and silently disappears.
  const headCursor = resolvedData?.nextCursor;
  useEffect(() => {
    if (!tail || rebuildingTail || loadingMore || headCursor === tail.from) return;
    if (!headCursor) {
      setTail(null);
      return;
    }
    const startedFor = key;
    setRebuildingTail(true);
    loadSessionTail((cursor, limit) => fetchSessions({ ...query, limit, cursor }), headCursor, tail.rows.length)
      .then(
        (next) => { if (keyRef.current === startedFor) setTail(next); },
        // A tail that can't be rebuilt is wrong, not just stale: fall back to
        // the live first page and let Load more start over.
        () => { if (keyRef.current === startedFor) setTail(null); },
      )
      .finally(() => setRebuildingTail(false));
    // query follows key; the reload must use the filters it was started with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [headCursor, tail, rebuildingTail, loadingMore]);

  const rows = [...(resolvedData?.sessions ?? []), ...(tail?.rows ?? [])].filter((row) => {
    const id = rowKey(row);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  // Same order as the server, so the day groups (and the times shown) follow
  // whichever time the list is sorted by and stay contiguous. Live runs lead.
  rows.sort((a, b) =>
    (isRunningRow(a) ? 0 : 1) - (isRunningRow(b) ? 0 : 1) ||
    sessionSortTime(b, sortParam) - sessionSortTime(a, sortParam) ||
    b.createdAt - a.createdAt ||
    a.sessionId.localeCompare(b.sessionId)
  );
  const counts = resolvedData?.counts;

  // Selection is a session key, not an index: SSE snapshots reorder and replace
  // rows constantly, and an index would silently point at a different run.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selectedIndex = selectedKey ? rows.findIndex((row) => rowKey(row) === selectedKey) : -1;
  const effectiveIndex = selectedIndex >= 0 ? selectedIndex : (rows.length > 0 ? 0 : -1);
  const selected = effectiveIndex >= 0 ? rows[effectiveIndex] : undefined;
  const openRow = openParam ? rows.find((row) => row.sessionId === openParam) : undefined;

  const select = useCallback((row: SessionRow) => {
    setSelectedKey(rowKey(row));
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-session-item="${CSS.escape(rowKey(row))}"]`)
        ?.scrollIntoView({ block: 'nearest' });
    });
  }, []);

  const [copySignal, setCopySignal] = useState(0);

  // Rows discarded from this page. The list refreshes off SSE snapshots, so the
  // server's dismissedAt lands a beat later; without this the row a reviewer
  // just discarded still reads as needing a look.
  const [justDismissed, setJustDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const discard = useCallback(async (row: SessionRow): Promise<void> => {
    await postSessionStop(row.sessionId, undefined, { project: row.project, reason: 'Discarded from the sessions list' });
    setJustDismissed((current) => new Set(current).add(rowKey(row)));
  }, []);

  const withParam = useCallback((changes: Record<string, string>): string => {
    const params = new URLSearchParams();
    const base: Record<string, string | undefined> = {
      window: q.window, status: statusFilter, triage: triageFilter, trigger: triggerFilter,
      mock: mockFilter, agent: agentFilter, project: projectFilter, approval: approvalFilter, q: searchParam, open: openParam,
      metric: metricFilter, results: resultsFilter, sort: sortParam, who: q.who,
    };
    for (const [k, v] of Object.entries(changes)) base[k] = v;
    for (const [k, v] of Object.entries(base)) if (v) params.set(k, v);
    const qs = params.toString();
    return qs ? `/sessions?${qs}` : '/sessions';
  }, [q.window, statusFilter, triageFilter, triggerFilter, mockFilter, agentFilter, projectFilter, approvalFilter, searchParam, openParam, metricFilter, resultsFilter, sortParam, q.who]);

  // Debounced URL sync for the search box.
  useEffect(() => {
    if (searchText === searchParam) return;
    const timer = setTimeout(() => {
      location.route(withParam({ q: searchText.trim(), open: '' }), true);
    }, 280);
    return () => clearTimeout(timer);
  }, [searchText, searchParam, withParam]);

  const commitAgent = (value: string) => {
    const next = value.trim();
    if (next === (agentFilter ?? '')) return;
    location.route(withParam({ agent: next, project: '' }));
  };

  // One keydown listener for the whole page. Selection lives in state (not DOM
  // focus) because the reader renders from it, so the handler moves the index
  // and lets render put the row and the reader back in sync.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      if (document.querySelector('dialog[open], [role="dialog"]')) return;
      if (event.key === '/') {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (rows.length === 0) return;
      if (event.key === 'j' || event.key === 'k') {
        event.preventDefault();
        const base = selectedIndex >= 0 ? selectedIndex : 0;
        const next = event.key === 'j'
          ? Math.min(base + (selectedIndex >= 0 ? 1 : 0), rows.length - 1)
          : Math.max(base - 1, 0);
        const row = rows[next];
        if (row) select(row);
        return;
      }
      if (event.key === 'c') {
        event.preventDefault();
        setCopySignal((n) => n + 1);
        return;
      }
      if (event.key === 'Enter') {
        const row = rows[effectiveIndex];
        if (!row) return;
        event.preventDefault();
        location.route(sessionHref(row));
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [rows, selectedIndex, effectiveIndex, select]);

  const nextCursor = tail ? tail.cursor : headCursor;
  const loadMore = async () => {
    if (!nextCursor || !headCursor || loadingMore || rebuildingTail) return;
    const startedFor = key;
    setLoadingMore(true);
    try {
      const next = await fetchSessions({ ...query, cursor: nextCursor });
      if (keyRef.current !== startedFor) return;
      setTail((current) => ({
        from: current?.from ?? headCursor,
        rows: [...(current?.rows ?? []), ...next.sessions],
        ...(next.nextCursor && { cursor: next.nextCursor }),
      }));
    } finally {
      setLoadingMore(false);
    }
  };

  const widerWindow = win === '30d' || win === '90d' ? 'all' : '30d';

  const groups: Array<{ key: string; label: string; rows: SessionRow[] }> = [];
  for (const row of rows) {
    const time = sessionSortTime(row, sortParam);
    const day = dayKey(time);
    const last = groups[groups.length - 1];
    if (last && last.key === day) last.rows.push(row);
    else groups.push({ key: day, label: dayLabel(time), rows: [row] });
  }

  const waitingCount = counts
    ? Math.max(0, counts.all - counts.running - counts.done - counts.idle - counts.failed - counts.incomplete)
    : undefined;
  const statusTab = (value: string, label: string, count: number | undefined, tone?: Tone): PageTab => ({
    id: value || 'all',
    label,
    count,
    tone,
    // Moving to a status nothing can be dismissed under drops the triage
    // filter with it, rather than leaving it applied behind a control that
    // is no longer on screen.
    href: withParam({ status: value, ...(hasDismissals(value) ? {} : { triage: '' }) }),
  });
  const statusTabs: PageTab[] = [
    statusTab('', 'All', counts?.all),
    statusTab('running', 'Running', counts?.running, 'running'),
    statusTab('suspended', 'Waiting', waitingCount, 'waiting'),
    statusTab('error', 'Failed', counts?.failed, 'failed'),
    statusTab('incomplete', 'Incomplete', counts?.incomplete, 'incomplete'),
    statusTab('completed', 'Done', counts?.done, 'done'),
    statusTab('idle', 'Idle', counts?.idle, 'neutral'),
  ];
  // A phone keeps the three views people open most; the other statuses are a
  // choice in the Filters sheet.
  const tabsShown = isPhone ? statusTabs.filter((tab) => PHONE_STATUS_TABS.has(tab.id)) : statusTabs;
  const statusOptions = statusTabs.map((tab) => ({ value: tab.id === 'all' ? '' : tab.id, label: String(tab.label) }));
  const windowOptions = [...WINDOWS, ...(EXTRA_WINDOWS.includes(win) ? [win] : [])]
    .map((value) => ({ value, label: WINDOW_LABELS[value] ?? value }));

  const windowSelect = (
    <div class="sessions-select sessions-window">
      <DashboardSelect
        ariaLabel="Time window"
        value={win}
        options={windowOptions}
        onChange={(value) => location.route(withParam({ window: value }))}
      />
    </div>
  );
  const head = (
    <PageHead
      title="Sessions"
      subtitle={counts ? `${counts.all.toLocaleString()} ${counts.all === 1 ? 'run' : 'runs'}` : undefined}
      actions={<PushBell category="sessions" />}
    />
  );

  const tabs = (
    <PageTabs
      class="sessions-tabs"
      label="Run status"
      cta={(
        <CtaButton icon={<Plus aria-hidden="true" strokeWidth={2} />} title="Pick an agent to run" onClick={() => openAgentPalette()}>New run</CtaButton>
      )}
      tabs={tabsShown}
      active={statusFilter || 'all'}
    />
  );

  // Which runs (search, agent, who, order) sit above both panes; what state
  // they ended in is the tab row. They all narrow the same list.
  const sheetFilterCount = [
    isPhone && !PHONE_STATUS_TABS.has(statusFilter || 'all'),
    followedCount > 0 && !agentFilter && !followingOn,
    win !== defaultWin,
    Boolean(agentFilter),
    sortParam !== undefined,
    triageFilter !== '',
  ].filter(Boolean).length + advancedFilterCount;

  // Search sits above both panes and what state the runs ended in is the tab
  // row. Everything else that narrows the list (who, agent, period, order)
  // folds behind one Filters button: a panel on a wide screen, a sheet on a phone.
  const tools = (
    <div class="sessions-tools" role="search" aria-label="Filter sessions">
      <label class="sessions-search">
        <Search aria-hidden="true" strokeWidth={1.8} />
        <input
          ref={searchRef}
          type="search"
          value={searchText}
          placeholder="Find a run by agent or output"
          aria-label="Search agent names and output text"
          onInput={(event) => setSearchText((event.target as HTMLInputElement).value)}
        />
        {!narrow && <kbd>/</kbd>}
      </label>
      <FilterSheet count={sheetFilterCount} class="sessions-filter-sheet" popover>
        {followedCount > 0 && !agentFilter && (
          <div class="sessions-seg" role="group" aria-label="Which agents">
            <a class={`sessions-seg-i${followingOn ? ' is-on' : ''}`} href={withParam({ who: '' })} aria-current={followingOn ? 'true' : undefined}>
              <Star class="sessions-seg-star" aria-hidden="true" strokeWidth={1.8} fill="currentColor" />
              Following <span class="sessions-seg-n">{followedCount}</span>
            </a>
            <a class={`sessions-seg-i${followingOn ? '' : ' is-on'}`} href={withParam({ who: 'all' })} aria-current={followingOn ? undefined : 'true'}>All agents</a>
          </div>
        )}
        <div class="filter-sheet-only is-phone-only sessions-select">
          <DashboardSelect
            ariaLabel="Status"
            value={statusFilter}
            options={statusOptions}
            onChange={(value) => location.route(withParam({ status: value, ...(hasDismissals(value) ? {} : { triage: '' }) }))}
          />
        </div>
        <div class="filter-sheet-only">{windowSelect}</div>
        <AgentFilterSelect options={agentOptions} value={agentFilter ?? ''} onChange={commitAgent} />
        <div class="sessions-select sessions-sort">
          <DashboardSelect
            ariaLabel="Sort by"
            value={sortParam ?? ''}
            options={SORTS}
            onChange={(value) => location.route(withParam({ sort: value }))}
          />
        </div>
        {/* Triage, not status, so it composes with the tabs: the counts drop the
            waved-off runs while it is on. Only a run that ended badly can be
            dismissed, so it stays out of the Running and Done views, and shows
            regardless while any triage filter is on, including the `dismissed`
            one the URL can still ask for, so no filter is ever applied by a
            control the reader cannot see. */}
        {(hasDismissals(statusFilter) || triageFilter !== '') && (
          <a
            class={`sessions-check${triageFilter !== '' ? ' is-on' : ''}`}
            href={withParam({ triage: hideDismissed ? '' : 'undismissed' })}
            role="switch"
            aria-checked={hideDismissed}
            title={onlyDismissed
              ? 'Showing only runs already reviewed and waved off'
              : 'Hide runs already reviewed and waved off'}
          >
            <span class="sessions-check-box" aria-hidden="true" />
            {onlyDismissed ? 'Only dismissed' : 'Hide dismissed'}
          </a>
        )}
        <details class="sessions-more" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
          <summary>
            <ListFilter aria-hidden="true" strokeWidth={1.8} />
            More filters{advancedFilterCount > 0 && <span class="sessions-more-n">{advancedFilterCount}</span>}
          </summary>
          <div class="sessions-more-grid">
            <div class="sessions-field">
              <span class="sessions-field-label">Trigger</span>
              <DashboardSelect ariaLabel="Trigger" value={triggerFilter} options={TRIGGER_OPTIONS} onChange={(value) => location.route(withParam({ trigger: value }))} />
            </div>
            <div class="sessions-field">
              <span class="sessions-field-label">Mock runs</span>
              <DashboardSelect ariaLabel="Mock runs" value={mockFilter} options={MOCK_OPTIONS} onChange={(value) => location.route(withParam({ mock: value }))} />
            </div>
          </div>
        </details>
      </FilterSheet>
    </div>
  );

  const scopeNotice = (metricFilter || resultsFilter) && (
    <div class="sessions-scope" role="status">
      <span class="sessions-scope-text">
        {resultsFilter
          ? 'Finished runs with results you have not opened yet. Opening a run clears it.'
          : <>Runs that recorded <strong>{humanizeMetric(metricFilter ?? '')}</strong>.</>}
      </span>
      <a class="sessions-scope-clear" href={withParam({ metric: '', results: '' })}>show all runs →</a>
    </div>
  );

  const listPane = (
    <div class="sessions-list">
      {resolvedError && <InlineError>Failed to load sessions: {resolvedError.message}</InlineError>}
      {resolvedData && resolvedData.errors.length > 0 && (
        <InlineError>Some {term('project', 2)} failed: <ul>{resolvedData.errors.map((e) => <li key={e.projectId}>{e.projectId}: {e.message}</li>)}</ul></InlineError>
      )}
      {resolvedLoading && <Card><Loading label="Loading sessions…" rows={8} /></Card>}
      {resolvedData && (rows.length === 0
        ? (
          <Card class="sessions-empty">
            <p class="sessions-empty-text">
              {searchParam
                ? <>No run mentions “{searchParam}”.</>
                : activeCount > 0 ? 'No sessions match the current filters.' : 'No sessions in this window.'}
            </p>
            <p class="sessions-empty-actions">
              {win !== 'all' && (
                <a class="ui-btn is-small" href={withParam({ window: widerWindow })}>
                  {widerWindow === 'all' ? 'Search all time' : `Widen to ${widerWindow}`}
                </a>
              )}
              {followingOn && <a class="ui-btn is-small" href={withParam({ who: 'all' })}>Show all agents</a>}
              {activeCount > 0 && <a class="ui-btn is-small is-ghost" href="/sessions">Clear all filters</a>}
            </p>
          </Card>
        )
        : groups.map((group) => (
          <Card key={group.key} title={group.label} class="sessions-day">
            {group.rows.map((row) => (
              <SessionListItem
                key={rowKey(row)}
                row={row}
                query={searchParam}
                dismissed={isDismissedRow(row, justDismissed, rowKey(row))}
                sort={sortParam}
                approved={isApproved(row)}
                selected={!narrow && selected !== undefined && rowKey(selected) === rowKey(row)}
                href={narrow ? withParam({ open: row.sessionId }) : sessionHref(row)}
                onSelect={narrow ? undefined : (event) => {
                  // Let modifier/middle clicks open the full session in a new tab.
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                  event.preventDefault();
                  // The router routes every same-origin anchor click at the window
                  // level without checking defaultPrevented, so stop it here.
                  event.stopPropagation();
                  select(row);
                }}
              />
            ))}
          </Card>
        )))}
      {nextCursor && (
        <BusyButton
          busy={loadingMore}
          class="ui-btn sessions-load-more"
          label="Load more"
          busyLabel="Loading…"
          onClick={loadMore}
        />
      )}
    </div>
  );

  // Phone (and a narrow window): one thing at a time. The list is the page;
  // tapping a run swaps in the reader, addressed by ?open= so back and share
  // both work.
  if (narrow && openRow) {
    const index = rows.findIndex((row) => rowKey(row) === rowKey(openRow));
    return (
      <div class="page-sessions is-phone is-reading" ref={pageRef}>
        <PageHead
          class="is-detail"
          title={displayName(openRow)}
          backHref={withParam({ open: '' })}
          backLabel="Back to sessions"
          search={false}
        />
        <PageWell class="sessions-well">
          <SessionReader
            row={openRow}
            newer={index > 0 ? rows[index - 1] : undefined}
            older={index >= 0 && index + 1 < rows.length ? rows[index + 1] : undefined}
            onNavigate={(row) => location.route(withParam({ open: row.sessionId }))}
            dismissed={isDismissedRow(openRow, justDismissed, rowKey(openRow))}
            onDiscard={discard}
            approved={isApproved(openRow)}
            approvedStreak={streakFor(openRow)}
            compact
          />
        </PageWell>
      </div>
    );
  }

  return (
    <div class={`page-sessions${narrow ? ' is-phone' : ' is-split'}`} ref={pageRef}>
      {head}
      {tabs}
      <PageWell class="sessions-well">
        {scopeNotice}
        {tools}
        {narrow || rows.length === 0
          ? listPane
          : (
            <div class="sessions-split">
              {listPane}
              {selected
                ? (
                  <SessionReader
                    row={selected}
                    newer={effectiveIndex > 0 ? rows[effectiveIndex - 1] : undefined}
                    older={effectiveIndex + 1 < rows.length ? rows[effectiveIndex + 1] : undefined}
                    onNavigate={select}
                    showKeyHints
                    copySignal={copySignal}
                    dismissed={isDismissedRow(selected, justDismissed, rowKey(selected))}
                    onDiscard={discard}
                    approved={isApproved(selected)}
                    approvedStreak={streakFor(selected)}
                  />
                )
                : <section class="ui-card sessions-reader is-blank"><p class="out-empty">Pick a run to read its output.</p></section>}
            </div>
          )}
        <p class="sessions-foot">
          {!narrow && (
            <span class="sessions-keys">
              <kbd>/</kbd> search · <kbd>j</kbd>/<kbd>k</kbd> next / previous run · <kbd>c</kbd> copy output · <kbd>enter</kbd> full session
            </span>
          )}
          <span>{streamFallback ? 'auto-refreshes every 10s' : 'live updates'}</span>
        </p>
      </PageWell>
    </div>
  );
}
