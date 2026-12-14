import { activeDuration } from '../../../../session/timing';
import { failureLabel } from '../../../../session/failure-label';
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Plus } from 'lucide-preact';
import type { CodingAgentActivitySummary, RunChatSummary } from '../../types';
import type { AgentHealth, ApprovalRow, AutoPausedSchedule, DeliveryPaceAgent, ProjectInfo, SerializedSchedule, SessionRow } from '../lib/api';
import { dismissCodingAgentActivity, fetchRunChats, fetchInfo, fetchAgents, fetchAgentHealth, fetchProjectChangesets, fetchSchedules, fetchSessions, fetchStoreRows, postSessionStop, setAgentSchedulePaused } from '../lib/api';
import { useFetch } from '../hooks/use-fetch';
import { useHomeSections } from '../hooks/use-home-sections';
import { useLiveHome, sessionRowKey, ORPHANED_LABEL, type ActivityEvent } from '../hooks/use-live-home';
import { isAttentionSessionDismissed, useGlobalApprovals } from '../hooks/use-global-approvals';
import { useSessionTail } from '../hooks/use-session-tail';
import { useTitle } from '../hooks/use-title';
import { useIsPhone } from '../hooks/use-is-phone';
import { useLocation } from 'preact-iso';
import { UpdateBanner } from '../components/update-banner';
import { NoAgentsYet } from '../components/no-agents-yet';
import { Loading } from '../components/loading';
import { aggregateMetricRange, AgentResultsRows, headline, latestMetricNotes, metricChipLabel, type MetricAgg, type MetricNote } from '../components/metric-results';
import { approvalHref, groupPendingByAgent, PendingChangesetRow, pendingNewestFirst, waitingSince } from '../components/pending-approval-card';
import { ApprovalAgentGroup, BrokenAgentRow, brokenAgentsNow, QuietAgentRow, quietAgentsNow, waitingRunsByAgent, type BrokenAgent } from '../components/attention-groups';
import { openAgentPalette } from '../components/agent-palette';
import { AgentAvatar, Card, CtaButton, LinkRow, ListLabel, PageHead, PageTabs, PageWell, RowList, StatusPill, ToneIcon, type PageTab, type Tone } from '../components/page-chrome';
import { displayAgentName, errorText, formatApprovalTime, formatRelativeTime, displayStatusLabel, humanizeMetric, plural, runTone, type RunTone } from '../lib/format';
import { pageTitle } from '../lib/brand';
import { term, termTitle } from '../lib/terms';
import { isIncompleteOutcome } from '../../../../session/status';
import { consumeUpdatePreview, previewUpdate } from '../lib/update-preview';
import { InlineError } from '../components/error-banner';
import { formatElapsedClock } from '../lib/format';
import { useNow } from '../hooks/use-now';
import { waitingChangesetEntries, type ChangesetEntry } from '../lib/changeset-entry';
import { sessionDestinationHref } from '../lib/links';
import { runChatLabel } from '../components/run-chat-status';

function formatCountdown(ms: number): string {
  if (ms <= 0) return 'now';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const LIVE_STATUSES = new Set(['running', 'resuming', 'continuing']);

function isLiveRow(row: SessionRow): boolean {
  // A suspended parent parked on a running delegated child is live work ("running
  // · subagent"), so it counts as running even though its raw status is suspended.
  return LIVE_STATUSES.has(row.status) || row.subagentActive === true;
}

const CLOSE_ICON = (
  <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M18 6 6 18" /><path d="M6 6 18 18" />
  </svg>
);

function FeedRow(props: { event: ActivityEvent }) {
  const { event } = props;
  return (
    <a class={`ui-row feed-row${event.fresh ? ' is-new' : ''}`} href={event.href}>
      <span class={`feed-dot ${event.tone}`} aria-hidden="true"></span>
      <span class="feed-agent">{event.agentName}</span>
      <span class={`feed-label ${event.tone}`}>{event.label}</span>
      <span class="feed-time" title={formatApprovalTime(event.at)}>{formatRelativeTime(event.at)}</span>
    </a>
  );
}

function RunningRow(props: { row: SessionRow; now: number; ticker: boolean }) {
  const { row, now } = props;
  const href = sessionDestinationHref(row);
  const activeMs = activeDuration(row.timing, now);
  // Live one-line tail of what the agent is doing right now. Capped upstream
  // (`ticker`) so a busy daemon doesn't exhaust the browser's per-host
  // connection budget; capless rows keep the static description.
  const tail = useSessionTail(row.sessionId, row.project, props.ticker);
  return (
    <a class="ui-row now-row" href={href}>
      <span class="now-dot" aria-hidden="true"></span>
      <div class="now-body">
        <div class="now-head">
          <span class="now-agent">{displayAgentName(row.agent.name, row.agent.filePath, row.agent.id)}</span>
          <span class="now-meta">{row.project} · {row.trigger}</span>
          {row.subagentActive && <span class="now-subagent" title="Work is running in a delegated subagent">subagent</span>}
        </div>
        {/* Purely visual preview of the session page it links to; hidden from AT
            so the transient fragments never pollute the link's accessible name. */}
        {tail
          ? <div class={tail.tool ? 'now-ticker tool' : 'now-ticker'} aria-hidden="true">
              <span class="now-ticker-line" key={`${tail.tool ?? ''}:${tail.text}`}>{tail.text}</span>
            </div>
          : <div class="now-desc">{row.agent.description || displayStatusLabel(row.status, row.errorCode, row.errorCause)}</div>}
      </div>
      <span class="now-elapsed" title="Active processing time">{activeMs === null ? 'Time unavailable' : formatElapsedClock(activeMs)}</span>
    </a>
  );
}

type CodingAgentRow =
  | { kind: 'chat'; key: string; at: number; item: RunChatSummary }
  | { kind: 'activity'; key: string; at: number; item: CodingAgentActivitySummary };

/** Coding agents on runs: the Mac app's chats with their exact state, and any other
 *  coding agent seen through its AgentUse tool calls, so home shows them while the runs are out of sight. */
export function CodingAgents(props: { chats: RunChatSummary[]; agents: CodingAgentActivitySummary[]; onDismissed?: () => void }) {
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const rows: CodingAgentRow[] = [
    ...props.chats.map((item) => ({ kind: 'chat' as const, key: `chat:${item.project}:${item.sessionId}`, at: item.at, item })),
    ...props.agents.map((item) => ({ kind: 'activity' as const, key: `activity:${item.project}:${item.sessionId}:${item.client}:${item.at}`, at: item.at, item })),
  ].filter((row) => !closed.has(row.key)).sort((a, b) => b.at - a.at);
  if (rows.length === 0) return null;
  const close = (row: Extract<CodingAgentRow, { kind: 'activity' }>) => {
    setClosed((current) => new Set(current).add(row.key));
    dismissCodingAgentActivity(row.item.project, row.item.sessionId, row.item.client).then(props.onDismissed, () => {
      setClosed((current) => {
        const next = new Set(current);
        next.delete(row.key);
        return next;
      });
    });
  };
  return (
    <Card class="home-coding" title="Coding agents on your runs" count={rows.length}>
      {rows.map((row) => (
        <a
          key={row.key}
          class={`ui-row now-row run-chat-row is-${row.kind === 'chat' ? row.item.state : 'activity'}`}
          href={`/sessions/${encodeURIComponent(row.item.sessionId)}?project=${encodeURIComponent(row.item.project)}`}
        >
          <span class="now-dot" aria-hidden="true"></span>
          <div class="now-body">
            <div class="now-head">
              <span class="now-agent">{row.item.agentName ?? row.item.sessionId}</span>
              <span class="now-meta">{row.item.project}</span>
            </div>
            {row.kind === 'chat' ? (
              <>
                <div class="now-desc" title={`${runChatLabel(row.item)} in the AgentUse tab`}>{runChatLabel(row.item)}</div>
                {row.item.state === 'done' && row.item.message && <div class="run-chat-row-message">{row.item.message}</div>}
              </>
            ) : (
              <div class="now-desc" title={`${row.item.client} last did: ${row.item.action}`}>{row.item.client}: {row.item.action}</div>
            )}
          </div>
          <span class="now-time" title={formatApprovalTime(row.at)}>{formatRelativeTime(row.at)}</span>
          {row.kind === 'activity' && (
            <button
              type="button"
              class="attn-dismiss"
              title="Close this card. It comes back if the coding agent works on the run again."
              aria-label={`Close ${row.item.client} on ${row.item.agentName ?? row.item.sessionId}`}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                close(row);
              }}
            >{CLOSE_ICON}</button>
          )}
        </a>
      ))}
    </Card>
  );
}

/** Owns the 1s elapsed-time clock so the tick re-renders these rows only, not
 *  the whole dashboard. */
function WorkingNow(props: { running: SessionRow[] }) {
  const now = useNow(true);
  return (
    <Card class="home-running" title="Working now" count={props.running.length}>
      {props.running.length === 0
        ? <div class="home-empty">Nothing is running right now.</div>
        : props.running.map((row, i) => <RunningRow key={`${row.project}:${row.sessionId}`} row={row} now={now} ticker={i < 3} />)}
    </Card>
  );
}

export function FailedRow(props: { row: SessionRow; onDismiss: (row: SessionRow) => void; label?: string }) {
  const { row } = props;
  const at = row.updatedAt || row.createdAt;
  const agentName = displayAgentName(row.agent.name, row.agent.filePath, row.agent.id);
  // A declared-incomplete run reads in amber and says WHY it stopped: its code
  // word is already the label, so repeating it as `incomplete · INCOMPLETE`
  // spends the row's one line of detail on nothing.
  const incomplete = isIncompleteOutcome(row.status, row.errorCode, row.errorCause);
  const detail = incomplete
    ? errorText(row.errorMessage)
    : (failureLabel(row.errorCause) ?? (errorText(row.errorMessage) || row.errorCode || ''));
  return (
    <a class="attn-row attn-run" href={sessionDestinationHref(row)}>
      <AgentAvatar name={agentName} />
      <div class="attn-row-body">
        <div class="attn-row-head">
          <span class="attn-row-name">{agentName}</span>
          <StatusPill tone={incomplete ? 'incomplete' : 'failed'}>{props.label ?? displayStatusLabel(row.status, row.errorCode, row.errorCause)}</StatusPill>
          <span class="attn-row-time" title={formatApprovalTime(at)}>{formatRelativeTime(at)}</span>
        </div>
        <div class="attn-row-meta">{row.project} · review or dismiss →</div>
        {!props.label && detail && <div class="attn-row-text">{detail}</div>}
      </div>
      <button
        type="button"
        class="attn-dismiss"
        title="Dismiss: mark this run reviewed and clear it from the list (its status is kept)"
        aria-label={`Dismiss ${agentName}`}
        onClick={(event) => {
          // The button lives inside the row link; keep the click from navigating.
          event.preventDefault();
          event.stopPropagation();
          props.onDismiss(row);
        }}
      >{CLOSE_ICON}</button>
    </a>
  );
}

/** How many needs-a-look rows show before the tail folds away. Pending gates are
 *  never folded: a waiting human is the whole point of the section. */
const ATTENTION_ROWS = 3;

/** How far back Home looks for runs still waiting on a review: the same 30
 *  days the approvals list covers. */
const ATTENTION_WINDOW = '30d';

/** How many dismissals are in flight at once during a bulk sweep. */
const DISMISS_ALL_CONCURRENCY = 4;

/** Run one daemon call per row, a few at a time: each one stops a session, so
 *  firing fifty at once would queue behind itself anyway and lose the running
 *  count. Returns how many failed, since a partial sweep leaves rows on screen
 *  and the reviewer deserves to know why. */
async function sweep<Row>(rows: Row[], act: (row: Row) => Promise<boolean>, onProgress: (done: number) => void): Promise<number> {
  let next = 0;
  let done = 0;
  let failures = 0;
  const worker = async (): Promise<void> => {
    while (next < rows.length) {
      const row = rows[next++]!;
      if (!await act(row)) failures += 1;
      onProgress(++done);
    }
  };
  await Promise.all(Array.from({ length: Math.min(DISMISS_ALL_CONCURRENCY, rows.length) }, worker));
  return failures;
}

/**
 * Clears the whole needs-a-look group in one go. Dismissing stops a run and
 * stamps it reviewed, which the per-row ✕ does one at a time — fine for two
 * rows, a chore for fifteen.
 *
 * It asks first, in place rather than in a dialog, and the ask says what the
 * click does, because a mis-click costs stopped runs. The confirm opens where
 * the button was, so the pointer is already near it, and Escape backs out.
 * While it works it counts up, so a slow sweep never looks stuck.
 */
function DismissAll<Row>(props: {
  rows: Row[];
  onDismissAll: (rows: Row[], onProgress: (done: number) => void) => Promise<number>;
  /** What the sweep does to each row: dismiss a failed run, reject a stale gate. */
  verb?: 'dismiss' | 'reject';
  /** Idle-button wording when "<verb> all N" does not fit, e.g. "reject 13 older than 2 days". */
  label?: string;
  /** One sentence the confirm shows: what happens to these rows. */
  consequence?: string;
}) {
  const verb = props.verb ?? 'dismiss';
  const [armed, setArmed] = useState(false);
  const [done, setDone] = useState<number | null>(null);
  const [failedCount, setFailedCount] = useState(0);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const total = props.rows.length;
  const busy = done !== null;
  const Verb = verb === 'reject' ? 'Reject' : 'Dismiss';

  // A row dismissed elsewhere (its own ✕, another tab) shrinks the group under
  // a primed confirm, so the count on the button stops matching what it clears.
  useEffect(() => { if (!busy) setArmed(false); }, [total]);
  useEffect(() => { if (armed) confirmRef.current?.focus(); }, [armed]);

  const run = () => {
    setArmed(false);
    setDone(0);
    void props.onDismissAll(props.rows, (n) => setDone(n))
      .then((count) => setFailedCount(count))
      .finally(() => setDone(null));
  };

  if (busy) {
    return (
      <span class="attn-bulk is-busy" role="status">
        <span class="attn-bulk-spinner" aria-hidden="true" />
        {verb === 'reject' ? 'Rejecting' : 'Dismissing'} {done} of {total}…
      </span>
    );
  }

  if (!armed) {
    return (
      <span class="attn-bulk">
        {failedCount > 0 && <span class="attn-dismiss-failed">{failedCount} could not be {verb === 'reject' ? 'rejected' : 'dismissed'}</span>}
        <button type="button" class={`attn-bulk-btn verb-${verb}`} onClick={() => { setArmed(true); setFailedCount(0); }}>
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
          {props.label ?? `${verb} all ${total}`}
        </button>
      </span>
    );
  }

  return (
    <span
      class="attn-bulk is-armed"
      role="group"
      aria-label={`${Verb} ${total}?`}
      onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); setArmed(false); } }}
    >
      <span class="attn-bulk-ask">{props.consequence ?? `${Verb} ${total}?`}</span>
      <span class="attn-bulk-choices">
        <button ref={confirmRef} type="button" class={`attn-bulk-confirm verb-${verb}`} onClick={run}>{Verb} {total}</button>
        <button type="button" class="attn-bulk-cancel" onClick={() => setArmed(false)}>Cancel</button>
      </span>
    </span>
  );
}

/** Turns a schedule that paused itself back on. The fix is the person's to
 *  make first; if it is not fixed, the next two failures pause it again. */
function ResumeButton(props: { onResume: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <>
      {failed && <span class="attn-dismiss-failed">{failed}</span>}
      <button
        type="button"
        class="attn-more attn-resume"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setFailed(null);
          props.onResume()
            .catch((error: Error) => setFailed(`could not resume: ${error.message}`))
            .finally(() => setBusy(false));
        }}
      >{busy ? 'resuming…' : 'resume schedule'}</button>
    </>
  );
}

/** Reviews shown before the tail folds. Twenty-plus open reviews is a real
 * state; the reviewer needs the latest few on screen, not all of them. */
const PENDING_ROWS = 8;

/** Recent-activity rows shown on Home; the full stream lives on /sessions. */
const FEED_LIMIT = 6;

/** Home's tab row: the whole picture, or one kind of trouble. */
const PHONE_WAITING_ROWS = 3;

/** Home on a phone: only what needs you, each kind of work one tap from its
 *  own screen. The full Home (Today, results, coming up, departments) is the
 *  Today sub view, ?section=today. */
function PhoneHomeSummary(props: {
  pending: ApprovalRow[];
  changesets: number;
  broken: BrokenAgent[];
  quietCount: number;
  running: SessionRow[];
  recent: SessionRow[];
}) {
  const waiting = pendingNewestFirst(props.pending).slice(0, PHONE_WAITING_ROWS);
  const total = props.pending.length + props.changesets;
  const agentsRecent = new Set(props.recent.map((row) => `${row.project}:${row.agent.filePath ?? row.agent.id}`)).size;
  const newestBroken = props.broken[0];
  const firstRunning = props.running[0];
  return (
    <div class="phone-home">
      <ListLabel count={total}>Waiting on you</ListLabel>
      {waiting.length === 0
        ? <RowList><LinkRow href="/approvals" tone="done" title="Nothing waiting on you" sub="Past decisions are in Approvals" /></RowList>
        : (
          <RowList>
            {waiting.map((row) => {
              const since = waitingSince(row);
              return (
                <LinkRow
                  key={`${row.project}:${row.sessionId}`}
                  href={approvalHref(row)}
                  tone="waiting"
                  title={displayAgentName(row.agentName, row.agentFilePath, row.agentId)}
                  sub={row.summary || row.prompt || row.project}
                  end={since !== undefined ? formatRelativeTime(since).replace(' ago', '') : undefined}
                />
              );
            })}
          </RowList>
        )}
      {total > waiting.length && <a class="phone-home-more ui-link" href="/approvals">See all {plural(total, 'approval')}</a>}
      <ListLabel>Also today</ListLabel>
      <RowList>
        {props.broken.length > 0 && (
          <LinkRow
            href="/?section=today&view=broken"
            tone="failed"
            title={`${plural(props.broken.length, 'broken agent')}`}
            sub={newestBroken ? `Newest: ${newestBroken.name}` : undefined}
          />
        )}
        {props.quietCount > 0 && <LinkRow href="/?section=today&view=quiet" tone="quiet" title={`${plural(props.quietCount, 'agent')} gone quiet`} />}
        <LinkRow
          href="/sessions?status=running"
          tone="running"
          title={props.running.length > 0 ? `${props.running.length} running` : 'Nothing running'}
          sub={firstRunning ? displayAgentName(firstRunning.agent.name, firstRunning.agent.filePath, firstRunning.agent.id) : undefined}
        />
        <LinkRow
          href="/?section=today"
          tone="done"
          title={`${plural(props.recent.length, 'run')} by ${plural(agentsRecent, 'agent')}`}
          sub="Last 24 hours: results, departments, coming up"
        />
      </RowList>
    </div>
  );
}

export type HomeView = 'attention' | 'waiting' | 'broken' | 'quiet' | 'running';

const HOME_VIEWS: ReadonlySet<string> = new Set<HomeView>(['attention', 'waiting', 'broken', 'quiet', 'running']);

function SectionLabel(props: { tone: Tone; label: string; count: number; note?: ComponentChildren; action?: ComponentChildren; id?: string }) {
  return (
    <h3 id={props.id} class="ui-section-label">
      <ToneIcon tone={props.tone} />
      {props.label}
      <span class="home-section-count">{props.count}</span>
      {props.note && <span class="ui-section-note">{props.note}</span>}
      {props.action && <span class="home-section-action">{props.action}</span>}
    </h3>
  );
}

/** What's blocked on a human: pending gates first, one row per agent, then
 *  broken agents, agents gone quiet, and runs stranded on a sub-agent that
 *  already ended. A stranded run is raw-status `suspended`, so it lands in
 *  none of the other groups — it used to fall through every home surface and
 *  sit invisible for days.
 *  Renders even when empty — "nothing waiting on you" is the answer the card
 *  exists to give. A tab narrows it to one section. */
function AttentionCard(props: {
  view: HomeView;
  pending: ApprovalRow[];
  changesets: ChangesetEntry[];
  /** Every undismissed failed run, what "dismiss all" clears. */
  failed: SessionRow[];
  broken: BrokenAgent[];
  quiet: DeliveryPaceAgent[];
  stranded: SessionRow[];
  /** Runs that ended waiting on a person; each counts against its agent's gate. */
  waitingRuns: SessionRow[];
  /** Scheduled agents with nothing flagged. */
  okCount: number;
  onDismissFailed: (row: SessionRow) => void;
  onDismissAll: (rows: SessionRow[], onProgress: (done: number) => void) => Promise<number>;
  onRejectGates: (rows: ApprovalRow[], onProgress: (done: number) => void) => Promise<number>;
  /** Schedules whose last fire was held because their approvals piled up. */
  held: Array<{ project: string; path: string }>;
  onResume: (project: string, path: string) => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [pendingOpen, setPendingOpen] = useState(false);
  const [brokenOpen, setBrokenOpen] = useState(false);
  const { view, pending, changesets, broken, quiet, stranded } = props;
  const now = useNow(pending.length + changesets.length > 0);
  const agentGroups = useMemo(() => groupPendingByAgent(pending, 'newest'), [pending]);
  const blocking = useMemo(() => waitingRunsByAgent(props.waitingRuns), [props.waitingRuns]);
  const pausedCount = broken.filter((agent) => agent.autoPause).length;
  const total = pending.length + changesets.length + broken.length + quiet.length + stranded.length;
  const shownGroups = pendingOpen ? agentGroups : agentGroups.slice(0, PENDING_ROWS);
  const foldedGroups = agentGroups.length - shownGroups.length;
  // Each list unfolds right under itself, so more broken agents appear where
  // the eye already is.
  const shownBroken = brokenOpen ? broken : broken.slice(0, ATTENTION_ROWS);
  const shownStranded = expanded ? stranded : stranded.slice(0, ATTENTION_ROWS);
  const folded = stranded.length - shownStranded.length;
  // Everything the ✕ can clear, folded tail included. Bulk dismissal works on
  // the whole group, not the rows that happen to be on screen.
  const reviewable = [...props.failed, ...stranded];
  const show = {
    waiting: view === 'attention' || view === 'waiting',
    broken: view === 'attention' || view === 'broken',
    quiet: view === 'attention' || view === 'quiet',
  };
  const waitingCount = pending.length + changesets.length;
  const empty = view === 'waiting' ? waitingCount === 0
    : view === 'broken' ? broken.length + stranded.length === 0
      : view === 'quiet' ? quiet.length === 0
        : total === 0;
  // One sweep for every failed and stranded run, named for what it clears: the
  // band's own count is agents, and this counts runs.
  const dismissAll = reviewable.length > 1 && (
    <DismissAll
      rows={reviewable}
      onDismissAll={props.onDismissAll}
      label={`Dismiss ${reviewable.length} failed runs`}
      consequence={`Mark all ${reviewable.length} failed and stranded runs as reviewed? They stay in Sessions.`}
    />
  );
  const emptyText = view === 'waiting' ? 'Nothing is waiting on you.'
    : view === 'broken' ? 'No agent is broken.'
      : view === 'quiet' ? 'Every scheduled agent is delivering at its usual pace.'
        : 'Nothing needs you. Every scheduled agent is delivering at its usual pace.';
  return (
    <Card class="home-attention" id="attn">
      {empty && <div class="home-empty">{emptyText}</div>}
      {show.waiting && waitingCount > 0 && (
        <>
          <SectionLabel
            id="attn-you"
            tone="waiting"
            label="Waiting on you"
            count={waitingCount}
            note={plural(agentGroups.length + changesets.length, 'agent')}
            action={pending.length > 0 && <a class="home-section-link" href="/approvals">See all {pending.length}</a>}
          />
          <div class="pending-rows">
            {shownGroups.map((group) => (
              <ApprovalAgentGroup
                key={group.key}
                group={group}
                now={now}
                blockingRuns={blocking.get(group.key) ?? 0}
                held={props.held.some((h) => h.project === group.project && Boolean(group.agentFilePath?.endsWith(`/${h.path}`)))}
                rejectStale={(rows) => (
                  <DismissAll
                    rows={rows}
                    onDismissAll={props.onRejectGates}
                    verb="reject"
                    label={`Reject ${rows.length} older than 2 days`}
                    consequence={`Reject ${plural(rows.length, 'ask')} older than 2 days? Each run records the rejection and ends.`}
                  />
                )}
              />
            ))}
            {changesets.map((row) => (
              <div class="pending-agent-group is-changeset" key={`changeset:${row.projectId}:${row.sessionId}`}>
                <ToneIcon tone="waiting" />
                <PendingChangesetRow row={row} now={now} />
              </div>
            ))}
            {(foldedGroups > 0 || pendingOpen) && (
              <button type="button" class="attn-more pending-more" onClick={() => setPendingOpen((on) => !on)}>
                {pendingOpen ? 'show fewer' : `show all ${agentGroups.length} agents waiting →`}
              </button>
            )}
          </div>
        </>
      )}
      {show.broken && broken.length > 0 && (
        <>
          <SectionLabel
            id="attn-broken"
            tone="failed"
            label="Broken"
            count={broken.length}
            note={pausedCount > 0 ? `${plural(pausedCount, 'schedule')} paused` : undefined}
            action={dismissAll}
          />
          {shownBroken.map((agent) => (
            <BrokenAgentRow
              key={agent.key}
              agent={agent}
              actions={<>
                {agent.autoPause && agent.path && <ResumeButton onResume={() => props.onResume(agent.project, agent.path!)} />}
                {agent.rows.length > 0 && (
                  <DismissAll
                    rows={agent.rows}
                    onDismissAll={props.onDismissAll}
                    label={agent.rows.length === 1 ? 'Dismiss' : `Dismiss ${agent.rows.length}`}
                    consequence={`Mark ${plural(agent.rows.length, 'failed run')} as reviewed? ${agent.rows.length === 1 ? 'It stays' : 'They stay'} in Sessions.`}
                  />
                )}
              </>}
            />
          ))}
          {broken.length > ATTENTION_ROWS && (
            <button type="button" class="attn-more pending-more" onClick={() => setBrokenOpen((on) => !on)}>
              {brokenOpen ? 'show fewer' : `show all ${broken.length} broken agents →`}
            </button>
          )}
        </>
      )}
      {show.broken && shownStranded.length > 0 && (
        <>
          <SectionLabel tone="failed" label="Stranded" count={stranded.length} note="the subagent it waited on ended" action={broken.length === 0 ? dismissAll : undefined} />
          {shownStranded.map((row) => (
            <FailedRow
              key={`${row.project}:${row.sessionId}`}
              row={row}
              label={ORPHANED_LABEL}
              onDismiss={props.onDismissFailed}
            />
          ))}
          {(folded > 0 || expanded) && (
            <button type="button" class="attn-more pending-more" onClick={() => setExpanded((on) => !on)}>
              {expanded ? 'show less' : `show all ${stranded.length} stranded →`}
            </button>
          )}
        </>
      )}
      {show.quiet && quiet.length > 0 && (
        <>
          <SectionLabel id="attn-quiet" tone="quiet" label="Gone quiet" count={quiet.length} note="running, but not delivering" />
          {quiet.map((agent) => <QuietAgentRow key={`${agent.project}::${agent.path}`} agent={agent} now={now} />)}
        </>
      )}
      <footer class="home-card-foot">
        <span class="home-ok"><ToneIcon tone="done" />{plural(props.okCount, 'scheduled agent')} OK</span>
        <a class="ui-link" href="/agents">All agents →</a>
      </footer>
    </Card>
  );
}

type Outcome = RunTone | 'incomplete';

/** Outcome words, in the order a row lists them. */
const OUTCOMES: Array<{ key: Outcome; label: string }> = [
  { key: 'ok', label: 'done' },
  { key: 'running', label: 'running' },
  { key: 'waiting', label: 'waiting' },
  { key: 'incomplete', label: 'incomplete' },
  { key: 'failed', label: 'failed' },
];

const emptyOutcomes = (): Record<Outcome, number> => ({ ok: 0, running: 0, waiting: 0, incomplete: 0, failed: 0 });

function outcomeOf(row: SessionRow): Outcome {
  if (isLiveRow(row)) return 'running';
  if (isIncompleteOutcome(row.status, row.errorCode, row.errorCause) || row.status === 'incomplete') return 'incomplete';
  return runTone(row.status);
}

/** "11 done · 2 failed", leaving out outcomes with no runs. */
export function outcomeLine(counts: Record<Outcome, number>): string {
  return OUTCOMES.filter((o) => counts[o.key] > 0).map((o) => `${counts[o.key]} ${o.label}`).join(' · ');
}

/** One agent's runs today inside its project. */
export interface TodayAgent {
  agentId: string;
  name: string;
  runs: number;
  outcomes: Record<Outcome, number>;
}

/** One project's work today: the unit Home groups finished work by. */
export interface TodayGroup {
  project: string;
  name: string;
  runs: number;
  outcomes: Record<Outcome, number>;
  /** Busiest first. */
  agents: TodayAgent[];
  latestAt: number;
}

export function startOfDay(at: number): number {
  const day = new Date(at);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
}

/** Runs with activity since `since`, one group per project, busiest first. */
export function groupTodayByProject(sessions: SessionRow[], since: number, projectName: (id: string) => string): TodayGroup[] {
  const groups = new Map<string, TodayGroup>();
  for (const row of sessions) {
    const at = row.updatedAt || row.createdAt;
    if (at < since) continue;
    let group = groups.get(row.project);
    if (!group) {
      group = { project: row.project, name: projectName(row.project), runs: 0, outcomes: emptyOutcomes(), agents: [], latestAt: 0 };
      groups.set(row.project, group);
    }
    const agentId = row.agent.id || row.agent.name;
    let agent = group.agents.find((candidate) => candidate.agentId === agentId);
    if (!agent) {
      agent = { agentId, name: displayAgentName(row.agent.name, row.agent.filePath, row.agent.id), runs: 0, outcomes: emptyOutcomes() };
      group.agents.push(agent);
    }
    const outcome = outcomeOf(row);
    agent.runs += 1;
    agent.outcomes[outcome] += 1;
    group.runs += 1;
    group.outcomes[outcome] += 1;
    group.latestAt = Math.max(group.latestAt, at);
  }
  for (const group of groups.values()) group.agents.sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
  return [...groups.values()].sort((a, b) => b.runs - a.runs || b.latestAt - a.latestAt);
}

/** "34 replies" for a metric with a unit, else "23 emails sorted". */
export function metricHeadline(agg: MetricAgg): string {
  const { big, name } = metricChipLabel(agg);
  const unitShown = agg.hasValue && !agg.mixedUnits && agg.unit !== null && agg.unit !== 'usd';
  return unitShown ? big : `${big} ${name.toLowerCase()}`;
}

/** The one line a project's day is summed up by: its biggest recorded result,
 *  else what its runs did. */
export function todayHeadline(group: TodayGroup, metrics: MetricAgg[]): string {
  const lead = metrics.find((agg) => headline(agg) > 0);
  if (lead) return metricHeadline(lead);
  const { ok, running, failed } = group.outcomes;
  if (ok > 0) return `${plural(ok, 'run')} done`;
  if (running > 0) return `${plural(running, 'run')} running`;
  if (failed > 0) return `${plural(failed, 'run')} failed`;
  return plural(group.runs, 'run');
}

/** What in a project waits on a person. */
interface ProjectNeeds {
  gates: ApprovalRow[];
  changesets: ChangesetEntry[];
  broken: BrokenAgent[];
  quiet: DeliveryPaceAgent[];
  stranded: SessionRow[];
}

function needsCount(needs: ProjectNeeds | undefined): number {
  if (!needs) return 0;
  return needs.gates.length + needs.changesets.length + needs.broken.length + needs.quiet.length + needs.stranded.length;
}

function NeedsPill(props: { needs: ProjectNeeds | undefined }) {
  const count = needsCount(props.needs);
  if (count === 0) return null;
  const asks = props.needs!.gates.length + props.needs!.changesets.length > 0;
  return <StatusPill tone={asks ? 'waiting' : 'failed'}>{count} {count === 1 ? 'needs' : 'need'} you</StatusPill>;
}

function TodayCard(props: {
  groups: TodayGroup[];
  headlines: Map<string, string>;
  needs: Map<string, ProjectNeeds>;
  selected: string | undefined;
  onSelect: (project: string) => void;
  loading: boolean;
  /** The 24-hour run tally under the list. */
  pulse: ComponentChildren;
}) {
  const agentCount = props.groups.reduce((sum, group) => sum + group.agents.length, 0);
  const runs = props.groups.reduce((sum, group) => sum + group.runs, 0);
  return (
    <Card
      class="home-today"
      title="Today"
      count={agentCount > 0 ? plural(agentCount, 'agent') : undefined}
      meta={runs > 0 ? plural(runs, 'run') : undefined}
    >
      {props.groups.length === 0
        ? (props.loading ? <Loading label="Loading today…" /> : <div class="home-empty">Nothing has run today yet.</div>)
        : props.groups.map((group) => {
          const on = group.project === props.selected;
          return (
            <button
              key={group.project}
              type="button"
              class={`ui-row today-row${on ? ' is-selected' : ''}`}
              aria-pressed={on}
              aria-controls="home-detail"
              onClick={() => props.onSelect(group.project)}
            >
              <AgentAvatar name={group.name} />
              <span class="today-row-body">
                <span class="today-row-top">
                  <span class="today-row-project">{group.name}</span>
                  <NeedsPill needs={props.needs.get(group.project)} />
                </span>
                <span class="today-row-headline">{props.headlines.get(group.project)}</span>
                <span class="today-row-agents">
                  {group.agents.map((agent) => `${agent.name} ${agent.runs}`).join(' · ')}
                </span>
              </span>
            </button>
          );
        })}
      <footer class="home-card-foot">
        <span class="home-pulse">{props.pulse}</span>
        <a class="ui-link" href="/sessions">All sessions →</a>
      </footer>
    </Card>
  );
}

/** Notes shown under "Latest results". */
const NOTE_LIMIT = 3;
/** Metrics compared with yesterday. */
const SINCE_LIMIT = 4;

function metricValue(agg: MetricAgg | undefined): string {
  return agg ? metricChipLabel(agg).big : '0';
}

/** The right column: what one project got done today, by agent, with what
 *  waits on a person there and the runs behind it. */
function TodayDetail(props: {
  group: TodayGroup;
  headline: string;
  needs: ProjectNeeds | undefined;
  metrics: MetricAgg[];
  yesterday: MetricAgg[];
  agentMetrics: (agentId: string) => MetricAgg[];
  notes: MetricNote[];
}) {
  const { group, needs } = props;
  const projectHref = `/agents/${encodeURIComponent(group.project)}`;
  const asks = (needs?.gates.length ?? 0) + (needs?.changesets.length ?? 0);
  const trouble = needs ? needs.broken.length + needs.quiet.length + needs.stranded.length : 0;
  const yesterday = new Map(props.yesterday.map((agg) => [agg.metric, agg]));
  const since = props.metrics.slice(0, SINCE_LIMIT);
  const agentName = (agentId: string | undefined) => group.agents.find((agent) => agent.agentId === agentId)?.name
    ?? (agentId ? displayAgentName(undefined, agentId, agentId) : undefined);
  const runsHref = group.agents.length === 1
    ? `/sessions?agent=${encodeURIComponent(group.agents[0]!.agentId)}&window=24h`
    : '/sessions?window=24h';
  return (
    <Card as="article" class="home-detail" id="home-detail">
      <header class="ui-card-head home-detail-head">
        <AgentAvatar name={group.name} size="lg" />
        <div class="home-detail-id">
          <h2 class="home-detail-name">{group.name}</h2>
          <span class="home-detail-sub">{plural(group.agents.length, 'agent')} · today</span>
        </div>
        <a class="ui-btn is-small is-ghost" href={projectHref}>Open {term('project')}</a>
      </header>
      <div class="home-detail-body">
        <h3 class="home-detail-title">{props.headline} today</h3>
        {needs && asks + trouble > 0 && (
          <div class="home-detail-needs">
            <div class="home-detail-needs-head">
              <StatusPill tone={asks > 0 ? 'waiting' : 'failed'}>Needs you</StatusPill>
              <span>{[asks > 0 ? plural(asks, 'ask') + ' waiting' : '', trouble > 0 ? plural(trouble, 'agent') + ' in trouble' : ''].filter(Boolean).join(' · ')}</span>
            </div>
            <ul class="home-detail-needs-list">
              {needs.gates.slice(0, NOTE_LIMIT).map((row) => (
                <li key={`gate:${row.sessionId}`}>
                  <a href={approvalHref(row)}>
                    <strong>{displayAgentName(row.agentName, row.agentFilePath, row.agentId)}</strong>
                    <span>{row.summary || row.prompt || 'waiting for your answer'}</span>
                  </a>
                </li>
              ))}
              {needs.changesets.slice(0, NOTE_LIMIT).map((row) => (
                <li key={`changeset:${row.sessionId}`}>
                  <a href={row.href}><strong>{row.targetAgentName ?? 'New agent'}</strong><span>{row.detail}</span></a>
                </li>
              ))}
              {needs.broken.map((agent) => (
                <li key={`broken:${agent.key}`}>
                  <a href={`/sessions?${new URLSearchParams({ agent: agent.name, status: 'error', who: 'all' }).toString()}`}>
                    <strong>{agent.name}</strong><span>{agent.autoPause ? 'schedule paused itself' : (agent.label ?? 'failing')}</span>
                  </a>
                </li>
              ))}
              {needs.quiet.map((agent) => (
                <li key={`quiet:${agent.path}`}>
                  <a href={`/sessions?${new URLSearchParams({ agent: agent.name, who: 'all' }).toString()}`}>
                    <strong>{agent.name}</strong><span>gone quiet</span>
                  </a>
                </li>
              ))}
              {needs.stranded.length > 0 && (
                <li><a href="#attn"><strong>{plural(needs.stranded.length, 'run')}</strong><span>stranded on a subagent that ended</span></a></li>
              )}
            </ul>
          </div>
        )}
        {since.length > 0 && (
          <section class="home-detail-section">
            <h4 class="home-detail-label">Since yesterday</h4>
            <dl class="home-since">
              {since.map((agg) => (
                <div class="home-since-row" key={agg.metric}>
                  <dt>{humanizeMetric(agg.metric)}</dt>
                  <dd><span class="home-since-was">{metricValue(yesterday.get(agg.metric))}</span> → <strong>{metricValue(agg)}</strong></dd>
                </div>
              ))}
            </dl>
          </section>
        )}
        <section class="home-detail-section">
          <h4 class="home-detail-label">By agent</h4>
          <div class="home-detail-list">
            {group.agents.map((agent) => {
              const metrics = props.agentMetrics(agent.agentId).filter((agg) => headline(agg) > 0);
              return (
                <a class="home-agent-row" key={agent.agentId} href={`/sessions?agent=${encodeURIComponent(agent.agentId)}&window=24h`}>
                  <span class="home-agent-row-name">{agent.name} · {plural(agent.runs, 'run')}</span>
                  <span class="home-agent-row-text">
                    {[...metrics.slice(0, 2).map(metricHeadline), outcomeLine(agent.outcomes)].filter(Boolean).join(' · ')}
                  </span>
                </a>
              );
            })}
          </div>
        </section>
        {props.notes.length > 0 && (
          <section class="home-detail-section">
            <h4 class="home-detail-label">Latest results</h4>
            <div class="home-notes">
              {props.notes.map((note) => {
                const body = (
                  <>
                    <span class="home-note-head">
                      <strong>{agentName(note.agentId) ?? humanizeMetric(note.metric)}</strong>
                      <span class="home-note-time" title={formatApprovalTime(note.at)}>{formatRelativeTime(note.at)}</span>
                    </span>
                    <span class="home-note-text">{note.note}</span>
                    <span class="home-note-metric">{humanizeMetric(note.metric)}</span>
                  </>
                );
                return note.sessionId
                  ? <a class="home-note" key={`${note.at}:${note.metric}`} href={`/sessions/${encodeURIComponent(note.sessionId)}?project=${encodeURIComponent(group.project)}`}>{body}</a>
                  : <div class="home-note" key={`${note.at}:${note.metric}`}>{body}</div>;
              })}
            </div>
          </section>
        )}
      </div>
      <footer class="home-detail-foot">
        {asks > 0 && <a class="ui-btn is-spot" href={`/approvals?project=${encodeURIComponent(group.project)}`}>Review {plural(asks, 'ask')}</a>}
        <a class="ui-btn" href={runsHref}>See runs</a>
        <a class="ui-link home-detail-all" href={projectHref}>All agents in {group.name} →</a>
      </footer>
    </Card>
  );
}

/** "today 2:30 PM", "tomorrow 7:30 AM", then "Monday 9:00 AM". */
function formatUpcoming(at: number, now: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const dayDiff = Math.round((startOfDay(at) - startOfDay(now)) / 86_400_000);
  if (dayDiff <= 0) return `today ${time}`;
  if (dayDiff === 1) return `tomorrow ${time}`;
  return `${date.toLocaleDateString([], { weekday: 'long' })} ${time}`;
}

const COMING_UP_LIMIT = 5;

/** The next few scheduled runs in plain terms; hidden when nothing is scheduled. */
function ComingUp(props: { schedules: SerializedSchedule[]; next: ComponentChildren }) {
  const now = Date.now();
  const upcoming = props.schedules
    .filter((s) => s.enabled && s.nextRun)
    .map((s) => ({ s, at: Date.parse(s.nextRun!) }))
    .filter((x) => Number.isFinite(x.at))
    .sort((a, b) => a.at - b.at)
    .slice(0, COMING_UP_LIMIT);
  if (upcoming.length === 0) return null;
  return (
    <Card class="home-coming" title="Coming up" meta={props.next}>
      {upcoming.map(({ s, at }) => (
        <a class="ui-row up-row" key={s.id} href="/schedules">
          <span class="up-when" title={formatApprovalTime(at)}>{formatUpcoming(at, now)}</span>
          <span class="up-agent">{displayAgentName(s.agentName, s.agentPath, s.agentPath)}</span>
          <span class="up-cadence">{s.human}</span>
        </a>
      ))}
      <footer class="home-card-foot"><span /><a class="ui-link" href="/schedules">All schedules →</a></footer>
    </Card>
  );
}

function RecentActivity(props: { feed: ActivityEvent[]; loading: boolean }) {
  return (
    <Card class="home-feed" title="Recent activity">
      {props.feed.length === 0
        ? (props.loading ? <Loading label="Loading activity…" /> : <div class="home-empty">No runs in the last 24 hours.</div>)
        : props.feed.slice(0, FEED_LIMIT).map((event) => <FeedRow key={event.key} event={event} />)}
      <footer class="home-card-foot"><span /><a class="ui-link" href="/sessions">Everything →</a></footer>
    </Card>
  );
}

function ProjectsCard(props: { projects: ProjectInfo[]; running: Map<string, number>; failed: Map<string, number>; defaultId: string | null | undefined; loading: boolean }) {
  return (
    <Card class="home-projects" title={termTitle('project', props.projects.length)} count={props.projects.length > 0 ? props.projects.length : undefined}>
      {props.projects.length === 0
        ? (props.loading ? <Loading label={`Loading ${term('project', 2)}…`} /> : null)
        : props.projects.map((project) => {
          const running = props.running.get(project.id) ?? 0;
          const failed = props.failed.get(project.id) ?? 0;
          const name = project.about?.name ?? project.id;
          return (
            <a class="ui-row project-row" key={project.id} href={`/agents/${encodeURIComponent(project.id)}`} title={`${project.id} · ${project.path}`}>
              <AgentAvatar name={name} size="sm" />
              <span class="project-row-name">
                {name}
                {project.id === props.defaultId && <span class="proj-default">default</span>}
              </span>
              <span class="project-row-stats">
                {plural(project.agentCount, 'agent')} · {plural(project.scheduleCount, 'schedule')}
                {running > 0 && <span class="project-row-running"> · {running} running</span>}
                {failed > 0 && <span class="project-row-failed"> · {failed} broken</span>}
              </span>
            </a>
          );
        })}
    </Card>
  );
}

/** "next run in 12:34" for the Coming up card. Owns its own 1s clock and the
 *  post-fire refetch loop. */
function NextRunStat(props: { nextSchedule: { at: number; agentPath: string }; refetch: () => void }) {
  const now = useNow(true);
  const countdownMs = props.nextSchedule.at - now;
  // When the countdown fires, the schedule's nextRun is stale until the
  // scheduler actually triggers (jitter can hold it past zero); keep
  // refetching every few seconds until nextRun rolls forward so the card
  // never hangs on a fired schedule.
  const countdownFired = countdownMs <= 0;
  const { refetch } = props;
  useEffect(() => {
    if (!countdownFired) return;
    const timer = setInterval(() => refetch(), 4000);
    return () => clearInterval(timer);
  }, [countdownFired, refetch]);
  const agent = props.nextSchedule.agentPath.replace(/\.agentuse$/, '');
  return (
    <span class="home-next-run" title={`Next scheduled run: ${agent}`}>
      {countdownFired
        ? <>next run <span class="home-countdown">is starting…</span></>
        : <>next run in <span class="home-countdown">{formatCountdown(countdownMs)}</span></>}
    </span>
  );
}

const EMPTY_HEALTH: AgentHealth[] = [];
const EMPTY_PAUSED: AutoPausedSchedule[] = [];

export default function Home() {
  useTitle(pageTitle());
  const [previewRequested] = useState(() => consumeUpdatePreview());
  const { data, error, loading } = useFetch('home', () => fetchInfo(), { refreshMs: 30_000 });
  const liveHome = useLiveHome();
  const attentionState = useGlobalApprovals();
  // The operator's first question is whether anything needs action. Fleet-wide
  // agent parsing and metric-store scans can be materially slower on large
  // installations, so do not let those secondary requests contend with the
  // sessions and approvals snapshots during the critical first paint.
  const primaryReady = data !== null && !liveHome.loading && !attentionState.loading;
  const projects = data?.projects ?? [];
  const changesetProjectIds = projects.map((project) => project.id).sort();
  const changesetReviews = useFetch(
    `home-changesets:${changesetProjectIds.join(',')}`,
    async () => {
      const results = await Promise.all(changesetProjectIds.map(async (projectId) => {
        try {
          const payload = await fetchProjectChangesets(projectId);
          return { rows: waitingChangesetEntries(payload.changesets), error: undefined };
        } catch (error) {
          return { rows: [] as ChangesetEntry[], error: `${projectId}: ${(error as Error).message}` };
        }
      }));
      return {
        rows: results.flatMap((result) => result.rows).sort((a, b) => b.updatedAt - a.updatedAt),
        errors: results.flatMap((result) => result.error ? [result.error] : []),
      };
    },
    { refreshMs: 30_000, enabled: data !== null && changesetProjectIds.length > 0 },
  );
  const pendingChangesets = changesetReviews.data?.rows ?? [];

  // Agent parse failures are counted on their project card, using the same
  // payload as /agents rather than hiding one aggregate warning in the footer.
  const agents = useFetch('home-agents', () => fetchAgents(), { refreshMs: 30_000, enabled: primaryReady });
  const failedAgentsByProject = new Map<string, number>();
  for (const failure of agents.data?.errors ?? []) {
    failedAgentsByProject.set(failure.projectId, (failedAgentsByProject.get(failure.projectId) ?? 0) + 1);
  }

  // Soonest upcoming scheduled run powers the hero countdown; refresh often
  // enough that a fired schedule rolls over to the next one without a reload.
  const schedules = useFetch('home-schedules', () => fetchSchedules(), { refreshMs: 60_000, enabled: primaryReady });
  const nextSchedule = useMemo(() => {
    let best: { at: number; agentPath: string } | null = null;
    for (const s of schedules.data?.schedules ?? []) {
      if (!s.enabled || !s.nextRun) continue;
      const at = Date.parse(s.nextRun);
      if (!Number.isFinite(at)) continue;
      if (!best || at < best.at) best = { at, agentPath: s.agentPath };
    }
    return best;
  }, [schedules.data]);

  // Which scheduled agents stopped delivering. Pace is learned from 30 days of
  // runs, so it moves slowly: a five-minute refresh is plenty.
  const agentHealth = useFetch('home-agent-health', () => fetchAgentHealth(), { refreshMs: 120_000, enabled: primaryReady });
  const scheduledKeys = useMemo(
    () => (schedules.data?.schedules ?? []).filter((s) => s.enabled && s.nextRun).map((s) => `${s.projectId}::${s.agentPath}`),
    [schedules.data],
  );
  const resumeSchedule = useCallback(async (project: string, path: string) => {
    await setAgentSchedulePaused(project, path, false);
    schedules.refetch();
  }, [schedules.refetch]);

  // Agent-recorded business metrics (reserved "metrics" store). Missing store
  // is normal and returns empty rows, so the section simply doesn't render.
  const metricRows = useFetch('home-metrics', () => fetchStoreRows('metrics'), { refreshMs: 60_000, enabled: primaryReady });

  const sections = useHomeSections();
  // The guided demo is product education, not fleet activity, so exclude it
  // from operational counts, attention queues, charts, and the activity feed.
  const operationalSessions = useMemo(
    () => liveHome.sessions.filter((session) => session.trigger !== 'onboarding'),
    [liveHome.sessions]
  );
  const running = useMemo(() => operationalSessions.filter(isLiveRow), [operationalSessions]);
  // subagentActive rows are live work (counted in `running`), not blocked on a
  // human, so they must not also show up as waiting.
  const waiting = useMemo(
    () => operationalSessions.filter((s) => s.status === 'suspended' && !s.subagentActive),
    [operationalSessions]
  );
  // Recent failures surface in "Needs your attention" alongside pending gates.
  // Not every failed-tone run is waiting on a human: runs the reviewer stopped
  // themselves (USER_STOPPED) or already reviewed and discarded (dismissedAt,
  // via the session page's Discard button or the row's hover ✕) are
  // acknowledged, so they stay out. The shared app-root dismissal mask hides a
  // just-dismissed row instantly even when Discard happened on another route.
  const dismissRow = useCallback((row: SessionRow): Promise<boolean> => {
    const identity = { project: row.project, sessionId: row.sessionId };
    attentionState.dismissAttentionSession(identity);
    return postSessionStop(row.sessionId, undefined, { project: row.project, reason: 'Discarded from home' })
      .then(() => true)
      .catch(() => {
        // Dismissal did not land; put the row back so it isn't silently lost.
        attentionState.restoreAttentionSession(identity);
        return false;
      });
  }, [attentionState.dismissAttentionSession, attentionState.restoreAttentionSession]);
  const dismissFailed = useCallback((row: SessionRow) => { void dismissRow(row); }, [dismissRow]);
  // Bulk dismissal is the same per-row call, a few at a time: each one stops a
  // session on the daemon, so firing fifty at once would queue behind itself
  // anyway and lose the running count. Returns how many failed, since a partial
  // sweep leaves rows on screen and the reviewer deserves to know why.
  const dismissAll = useCallback(
    (rows: SessionRow[], onProgress: (done: number) => void) => sweep(rows, dismissRow, onProgress),
    [dismissRow],
  );
  // Stopping a suspended gate is delivered as a REJECT decision, so each agent
  // records the rejection before it ends, exactly as a reviewer's Reject does.
  const rejectGates = useCallback(
    (rows: ApprovalRow[], onProgress: (done: number) => void) => sweep(rows, (row) =>
      postSessionStop(row.sessionId, undefined, { project: row.project, reason: 'Rejected from home: older than 2 days' })
        .then(() => true)
        .catch(() => false), onProgress),
    [],
  );
  const dismissedAttention = attentionState.dismissedAttentionSessions;
  // Not truncated here: the section itself folds the tail behind "show all", so
  // the header count is the real number of runs waiting on a review.
  //
  // Undismissed failures from the approvals' 30-day window, not the 24 hours
  // the rest of Home charts: borrowing that window made a day-old failure
  // vanish from here without anyone dismissing it. Not 'all': a large
  // project's full history times out the list request and returns it partial.
  // Until the wider list arrives, the 24h rows stand in so first paint is not
  // empty.
  const undismissedFailures = useFetch(
    'home-undismissed-failures',
    () => fetchSessions({ window: ATTENTION_WINDOW, status: 'error', triage: 'undismissed' }),
    { refreshMs: 30_000, enabled: primaryReady },
  );
  const runChats = useFetch('home-run-chats', () => fetchRunChats(), { refreshMs: 5_000, enabled: primaryReady });
  const waitingRuns = useFetch(
    'home-waiting-runs',
    () => fetchSessions({ window: ATTENTION_WINDOW, status: 'incomplete', triage: 'undismissed' }),
    { refreshMs: 60_000, enabled: primaryReady },
  );
  const failedRecent = useMemo(() => (undismissedFailures.data?.sessions ?? operationalSessions)
    .filter((s) => s.trigger !== 'onboarding' && runTone(s.status) === 'failed'
      && !isIncompleteOutcome(s.status, s.errorCode, s.errorCause)
      && s.errorCode !== 'USER_STOPPED' && s.dismissedAt === undefined
      && !isAttentionSessionDismissed(dismissedAttention, s))
    .sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt)), [undismissedFailures.data, operationalSessions, dismissedAttention]);
  // Runs parked on a delegated sub-agent that has since ended. They read as
  // `suspended`, so neither the failed filter above nor the pending-gate list
  // catches them, yet nothing will ever move them: the only way out is a human
  // stopping the run. Dismissing one stops it, which is exactly the fix.
  const orphanedGates = liveHome.suspendedGates.orphaned;
  const strandedRecent = useMemo(() => operationalSessions
    .filter((s) => orphanedGates.has(sessionRowKey(s)) && s.dismissedAt === undefined
      && !isAttentionSessionDismissed(dismissedAttention, s))
    .sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt)), [operationalSessions, orphanedGates, dismissedAttention]);
  // Suspended rows with no live or expired gate are mid-flight (a delegated
  // leaf running under a decided cascade approval, or a resume in progress),
  // so don't advertise them as blocked on a human.
  const allWaitingResuming = liveHome.suspendedGates.loaded && waiting.every((s) =>
    !liveHome.suspendedGates.pending.has(sessionRowKey(s)) && !liveHome.suspendedGates.expired.has(sessionRowKey(s)));

  const noProjects = Boolean(data) && projects.length === 0;
  const noAgents = Boolean(data) && projects.length > 0 && projects.every((project) => project.agentCount === 0);
  const runningByProject = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of running) counts.set(row.project, (counts.get(row.project) ?? 0) + 1);
    return counts;
  }, [running]);

  const health = agentHealth.data?.agents ?? EMPTY_HEALTH;
  const autoPaused = schedules.data?.autoPaused ?? EMPTY_PAUSED;
  const broken = useMemo(() => brokenAgentsNow(failedRecent, autoPaused, health), [failedRecent, autoPaused, health]);
  const quiet = useMemo(() => quietAgentsNow(health, broken), [health, broken]);
  const okCount = useMemo(() => {
    const flagged = new Set([...broken.map((agent) => agent.key), ...quiet.map((agent) => `${agent.project}::${agent.path}`)]);
    return scheduledKeys.filter((key) => !flagged.has(key)).length;
  }, [broken, quiet, scheduledKeys]);
  const pendingRows = liveHome.pendingRows;
  const waitingOnYou = pendingRows.length + pendingChangesets.length;
  const attentionTotal = waitingOnYou + broken.length + quiet.length + strandedRecent.length;

  const needsByProject = useMemo(() => {
    const needs = new Map<string, ProjectNeeds>();
    const of = (project: string) => {
      let entry = needs.get(project);
      if (!entry) {
        entry = { gates: [], changesets: [], broken: [], quiet: [], stranded: [] };
        needs.set(project, entry);
      }
      return entry;
    };
    for (const row of pendingRows) of(row.project).gates.push(row);
    for (const row of pendingChangesets) of(row.projectId).changesets.push(row);
    for (const agent of broken) of(agent.project).broken.push(agent);
    for (const agent of quiet) of(agent.project).quiet.push(agent);
    for (const row of strandedRecent) of(row.project).stranded.push(row);
    return needs;
  }, [pendingRows, pendingChangesets, broken, quiet, strandedRecent]);

  // Today means since local midnight; the day rolls over on the next refresh.
  const dayStart = startOfDay(Date.now());
  const projectNames = useMemo(() => new Map(projects.map((project) => [project.id, project.about?.name ?? project.id])), [projects]);
  const todayGroups = useMemo(
    () => groupTodayByProject(operationalSessions, dayStart, (id) => projectNames.get(id) ?? id),
    [operationalSessions, dayStart, projectNames],
  );
  const metricsToday = useMemo(() => {
    const byProject = new Map<string, MetricAgg[]>();
    for (const group of todayGroups) {
      byProject.set(group.project, aggregateMetricRange(metricRows.data, { from: dayStart, projectId: group.project })
        .sort((a, b) => headline(b) - headline(a) || b.latestAt - a.latestAt));
    }
    return byProject;
  }, [todayGroups, metricRows.data, dayStart]);
  const headlines = useMemo(
    () => new Map(todayGroups.map((group) => [group.project, todayHeadline(group, metricsToday.get(group.project) ?? [])])),
    [todayGroups, metricsToday],
  );
  const [picked, setPicked] = useState<string | undefined>(undefined);
  const selected = todayGroups.find((group) => group.project === picked) ?? todayGroups[0];
  const detailYesterday = useMemo(
    () => selected ? aggregateMetricRange(metricRows.data, { from: startOfDay(dayStart - 1), to: dayStart, projectId: selected.project }) : [],
    [selected?.project, metricRows.data, dayStart],
  );
  const detailNotes = useMemo(
    () => selected ? latestMetricNotes(metricRows.data, { from: dayStart, projectId: selected.project }, NOTE_LIMIT) : [],
    [selected?.project, metricRows.data, dayStart],
  );
  const agentMetrics = useCallback(
    (agentId: string) => selected ? aggregateMetricRange(metricRows.data, { from: dayStart, projectId: selected.project, agentId }) : [],
    [selected?.project, metricRows.data, dayStart],
  );
  const detailRef = useRef<HTMLDivElement>(null);
  const pick = (project: string) => {
    setPicked(project);
    // Stacked (one column), the detail sits below the lists: bring it into view.
    if (window.matchMedia('(max-width: 1100px)').matches) {
      requestAnimationFrame(() => detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    }
  };

  const location = useLocation();
  const isPhone = useIsPhone();
  const phoneSummary = isPhone && location.query.section !== 'today';
  const [view, setView] = useState<HomeView>(() => {
    const asked = location.query.view;
    return asked && HOME_VIEWS.has(asked) ? asked as HomeView : 'attention';
  });

  const runs24h = operationalSessions.length;
  // Crashes only, matching the /sessions?status=error filter this stat links to.
  // A run the agent declared incomplete is listed under its own filter there.
  const failed24h = operationalSessions.filter((s) =>
    runTone(s.status) === 'failed' && !isIncompleteOutcome(s.status, s.errorCode, s.errorCause)).length;
  const ended24h = operationalSessions.filter((s) => { const t = runTone(s.status); return t === 'ok' || t === 'failed'; }).length;
  const successPct = ended24h > 0 ? Math.round(((ended24h - failed24h) / ended24h) * 100) : null;
  const pulse = runs24h > 0
    ? <>
        {plural(runs24h, 'run')} in the last 24 hours
        {successPct !== null && <> · {successPct}% succeeded</>}
        {failed24h > 0 && <> · <a class="home-pulse-failed" href="/sessions?status=error">{failed24h} failed</a></>}
      </>
    : 'No runs in the last 24 hours';

  const subtitle = attentionTotal > 0
    ? `${attentionTotal} need${attentionTotal === 1 ? 's' : ''} attention`
    : waiting.length > 0
      ? `${plural(waiting.length, 'session')} ${allWaitingResuming ? 'resuming' : 'suspended'}`
      : 'Nothing needs you';

  if (noProjects || noAgents) {
    return (
      <div class="page-home">
        <PageHead title="Home" subtitle="No agents yet" />
        <PageWell layout="narrow" class="home-well">
          <NoAgentsYet noProjects={noProjects} />
        </PageWell>
      </div>
    );
  }

  const tabs: PageTab[] = [
    { id: 'attention', label: 'Needs attention', count: attentionTotal, tone: 'neutral' },
    { id: 'waiting', label: 'Waiting on you', count: waitingOnYou, tone: 'waiting' },
    { id: 'broken', label: 'Broken', count: broken.length + strandedRecent.length, tone: 'failed' },
    { id: 'quiet', label: 'Gone quiet', count: quiet.length, tone: 'quiet' },
    { id: 'running', label: 'Running', count: running.length, tone: 'running' },
  ];
  const overview = view === 'attention';
  const showRunning = view === 'running' || (overview && sections.isVisible('running') && running.length > 0);
  const chats = runChats.data;
  const showChats = (view === 'running' || (overview && sections.isVisible('running')))
    && chats !== null && chats.chats.length + chats.agents.length > 0;
  const showAttention = view !== 'running' && (!overview || sections.isVisible('attention'));
  const showToday = sections.isVisible('latest');

  if (phoneSummary) {
    return (
      <div class="page-home is-phone-summary">
        <PageHead
          title="Home"
          subtitle={subtitle}
          actions={<CtaButton icon={<Plus aria-hidden="true" strokeWidth={2} />} aria-label="New run" title="Pick an agent to run" onClick={() => openAgentPalette()}>New run</CtaButton>}
        />
        <PageWell class="home-well">
          <PhoneHomeSummary
            pending={pendingRows}
            changesets={pendingChangesets.length}
            broken={broken}
            quietCount={quiet.length}
            running={running}
            recent={operationalSessions}
          />
        </PageWell>
      </div>
    );
  }

  return (
    <div class="page-home">
      <PageHead
        title={isPhone ? 'Today' : 'Home'}
        subtitle={subtitle}
        {...(isPhone ? { backHref: '/', backLabel: 'Back to Home' } : {})}
      />
      <PageTabs
        label="Filter Home"
        cta={(
          <CtaButton icon={<Plus aria-hidden="true" strokeWidth={2} />} aria-label="New run" title="Pick an agent to run" onClick={() => openAgentPalette()}>
            <span class="home-cta-label">New run</span>
          </CtaButton>
        )}
        tabs={tabs}
        active={view}
        onSelect={(id) => { if (HOME_VIEWS.has(id)) setView(id as HomeView); }}
      />
      <PageWell layout="split" class="home-well">
        {((previewRequested && data) || data?.update || error || liveHome.error || (changesetReviews.data?.errors.length ?? 0) > 0) && (
          <div class="home-notices">
            {(previewRequested && data)
              ? <UpdateBanner update={previewUpdate(data.version)} persistDismissal={false} />
              : data?.update && <UpdateBanner update={data.update} />}
            {error && <InlineError>Failed to load: {error.message}</InlineError>}
            {liveHome.error && <InlineError>Failed to load sessions: {liveHome.error.message}</InlineError>}
            {(changesetReviews.data?.errors.length ?? 0) > 0 && <InlineError>Failed to load some change reviews: {changesetReviews.data!.errors.join('; ')}</InlineError>}
          </div>
        )}
        <div class="well-stack home-main">
          {showRunning && <WorkingNow running={running} />}
          {showChats && <CodingAgents chats={chats.chats} agents={chats.agents} onDismissed={runChats.refetch} />}
          {showAttention && (
            <AttentionCard
              view={view}
              pending={pendingRows}
              changesets={pendingChangesets}
              failed={failedRecent}
              broken={broken}
              quiet={quiet}
              stranded={strandedRecent}
              waitingRuns={waitingRuns.data?.sessions ?? []}
              okCount={okCount}
              onDismissFailed={dismissFailed}
              onDismissAll={dismissAll}
              onRejectGates={rejectGates}
              held={schedules.data?.held ?? []}
              onResume={resumeSchedule}
            />
          )}
        </div>
        <div class="well-stack home-side" ref={detailRef}>
          {overview && showToday && (
            <TodayCard
              groups={todayGroups}
              headlines={headlines}
              needs={needsByProject}
              selected={selected?.project}
              onSelect={pick}
              loading={liveHome.loading}
              pulse={pulse}
            />
          )}
          {showToday && selected && (
            <TodayDetail
              group={selected}
              headline={headlines.get(selected.project) ?? ''}
              needs={needsByProject.get(selected.project)}
              metrics={metricsToday.get(selected.project) ?? []}
              yesterday={detailYesterday}
              agentMetrics={agentMetrics}
              notes={detailNotes}
            />
          )}
          {sections.isVisible('results') && <AgentResultsRows payload={metricRows.data} agents={agents.data?.agents} />}
          {sections.isVisible('coming-up') && (
            <ComingUp
              schedules={schedules.data?.schedules ?? []}
              next={nextSchedule && <NextRunStat nextSchedule={nextSchedule} refetch={schedules.refetch} />}
            />
          )}
          {sections.isVisible('feed') && <RecentActivity feed={liveHome.feed} loading={liveHome.loading} />}
          {sections.isVisible('projects') && (
            <ProjectsCard
              projects={projects}
              running={runningByProject}
              failed={failedAgentsByProject}
              defaultId={data?.default}
              loading={loading}
            />
          )}
        </div>
        {data && (
          <footer class="home-version-foot">
            <span>AgentUse</span>
            <span>
              {data.dev && <span class="home-dev-tag" title="Unreleased development build">dev</span>}
              v{data.version}
            </span>
          </footer>
        )}
      </PageWell>
    </div>
  );
}
