import { useLocation } from 'preact-iso';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ApprovalRow, ApprovalsListPayload } from '../lib/api';
import { fetchAgents, fetchApprovals } from '../lib/api';
import { useFetch } from '../hooks/use-fetch';
import { useApprovalsStream } from '../hooks/use-approvals-stream';
import { useTitle } from '../hooks/use-title';
import { useRunAgent } from '../hooks/use-run-agent';
import { useElementWidth } from '../hooks/use-element-width';
import { Loading } from '../components/loading';
import { PushBell } from '../components/push-bell';
import { PendingApprovalItem, approvalHref, groupPendingByAgent, pendingGroupId } from '../components/pending-approval-card';
import { withPanelQuery } from '../lib/side-panel';
import { AgentAvatar, Card, FilterSheet, PageHead, PageTabs, PageWell, StatusPill, type Tone } from '../components/page-chrome';
import { syncAppBadge } from '../lib/badge';
import { displayAgentName, formatApprovalTime, formatRelativeTime } from '../lib/format';
import { pageTitle } from '../lib/brand';
import { agentDetailHref } from '../lib/links';
import { term } from '../lib/terms';
import type { AgentApprovalStats, ApprovalOutcome, ApprovalWindow } from '../lib/approval-stats';
import { InlineError } from '../components/error-banner';
import {
  SLOW_REPLY_MS,
  agentApprovalStats,
  agentRunPathResolver,
  approvalOutcome,
  decidedThisWeek,
  decidedViaSlack,
  formatCompactAge,
  formatReplyDuration,
  pendingHeadline,
  pendingSessionIds,
  recordSentence,
  reviewerLabel,
  statsByKey,
  windowLabel,
} from '../lib/approval-stats';

/** Rows shown before "After your call" folds; a week of decisions is long. */
const DECIDED_FOLD = 8;
const WINDOWS: Array<{ id: ApprovalWindow; label: string }> = [
  { id: '7', label: '7 days' },
  { id: '30', label: '30 days' },
  { id: 'all', label: 'All' },
];

type View = 'waiting' | 'after' | 'agents';

/** Rows link to where a decision is actually made: the change set review
 *  page when the row has one, otherwise the session. A row with no resume
 *  token has nothing to open, so it renders static. */
export function sessionHref(row: ApprovalRow, multiProject: boolean): string | null {
  if (row.resumeToken === undefined) return null;
  const params = new URLSearchParams();
  if (row.resumeToken) params.set('token', row.resumeToken);
  if (row.reviewHref) {
    const query = params.toString();
    return query ? `${row.reviewHref}?${query}` : row.reviewHref;
  }
  if (multiProject) params.set('project', row.project);
  return `/sessions/${encodeURIComponent(row.sessionId)}?${params.toString()}`;
}

// The approval prompt (what actually needs a decision) beats the agent's static
// description for the supporting line; clamp so one row can't run away.
function summaryText(row: ApprovalRow): string {
  const text = row.summary || row.prompt || row.agentDescription || '';
  return text.length > 220 ? `${text.slice(0, 220)}…` : text;
}

function windowFrom(value: string | undefined): ApprovalWindow {
  return value === '7' || value === 'all' ? value : '30';
}

function viewFrom(value: string | undefined): View {
  return value === 'after' || value === 'agents' ? value : 'waiting';
}

/** The reviewer's call as a pill: the word plus a glyph, never colour alone. */
const CALL_TONE: Record<ApprovalRow['status'], Tone> = {
  pending: 'waiting',
  approved: 'ok',
  commented: 'running',
  rejected: 'neutral',
  expired: 'failed',
  errored: 'failed',
};
const CALL_LABEL: Record<ApprovalRow['status'], string> = {
  pending: 'Waiting',
  approved: 'Approved',
  commented: 'Commented',
  rejected: 'Rejected',
  expired: 'Missed',
  errored: 'Errored',
};

/** The run's own status after the reviewer answered: a pill naming it, a short
 *  note, and at most one thing to do about it. */
function OutcomeCell(props: {
  outcome: ApprovalOutcome;
  agentPath: string | undefined;
  project: string;
  onJump: (anchor: string) => void;
}) {
  const { outcome } = props;
  const { run, busy, error } = useRunAgent(props.agentPath ?? '', props.project);
  const action = (label: string) => props.agentPath
    ? (
      <button
        type="button"
        class="appr-outcome-action"
        disabled={busy}
        title={error ?? `Run this agent again`}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); void run(); }}
      >{label}</button>
    )
    : null;

  switch (outcome.kind) {
    case 'running':
      return (
        <span class="appr-outcome">
          <StatusPill tone="running">running{outcome.sinceMs !== undefined ? ` · ${formatCompactAge(outcome.sinceMs)} in` : ''}</StatusPill>
        </span>
      );
    case 'failed':
      return (
        <span class="appr-outcome">
          <StatusPill tone="failed">failed</StatusPill>
          {outcome.text && <span class="appr-outcome-note" title={outcome.text}>{outcome.text}</span>}
          {action('Retry')}
        </span>
      );
    case 'revised':
      return (
        <span class="appr-outcome">
          {outcome.anchor
            ? (
              <a
                class="appr-outcome-jump"
                href={`#${outcome.anchor}`}
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); props.onJump(outcome.anchor!); }}
              ><StatusPill tone="waiting">revised · waiting on you</StatusPill></a>
            )
            : <StatusPill tone="neutral">revised</StatusPill>}
        </span>
      );
    case 'stopped':
      return (
        <span class="appr-outcome">
          <StatusPill tone="neutral">stopped</StatusPill>
          <span class="appr-outcome-note">nothing sent</span>
        </span>
      );
    case 'missed':
      return (
        <span class="appr-outcome">
          <StatusPill tone="failed">missed</StatusPill>
          <span class="appr-outcome-note">never sent</span>
          {action('Run again')}
        </span>
      );
    default:
      return (
        <span class="appr-outcome">
          <StatusPill tone="done">completed</StatusPill>
        </span>
      );
  }
}

/** One settled gate: the call, who asked, what was asked, when it was decided,
 *  and what the run did next. */
function DecidedRow(props: {
  row: ApprovalRow;
  multiProject: boolean;
  outcome: ApprovalOutcome;
  agentPath: string | undefined;
  onJump: (anchor: string) => void;
}) {
  const { row, multiProject, outcome } = props;
  const href = sessionHref(row, multiProject);
  const attention = outcome.kind === 'failed' || outcome.kind === 'missed';
  const decidedAt = row.decisionAt ?? row.expiresAt;
  const who = row.status === 'expired' ? 'nobody' : reviewerLabel(row);
  const channel = row.status === 'expired' ? null : (decidedViaSlack(row) ? 'Slack' : 'web');
  const name = displayAgentName(row.agentName, row.agentFilePath, row.agentId);

  const inner = (
    <>
      <span class="appr-call"><StatusPill tone={CALL_TONE[row.status]}>{CALL_LABEL[row.status]}</StatusPill></span>
      <span class="appr-agent">
        <AgentAvatar name={name} size="sm" />
        <span class="appr-agent-text">
          <span class="appr-agent-name">{name}</span>
          <span class="appr-agent-project">{row.project}</span>
        </span>
      </span>
      <span class="appr-asked">
        {summaryText(row)}
        {row.decisionComment && <span class="appr-comment"> “{row.decisionComment}”</span>}
      </span>
      <span class="appr-decided" title={formatApprovalTime(decidedAt)}>
        {who}
        {channel && <> · <span class="appr-channel">{channel}</span></>}
        <span class="appr-decided-when">{row.status === 'expired' ? `expired ${formatRelativeTime(decidedAt)}` : formatRelativeTime(decidedAt)}</span>
      </span>
      <OutcomeCell outcome={outcome} agentPath={props.agentPath} project={row.project} onJump={props.onJump} />
    </>
  );

  const cls = `appr-row${attention ? ' attention' : ''}`;
  return href
    ? <a class={cls} href={href}>{inner}</a>
    : <div class={`${cls} appr-static`}>{inner}</div>;
}

function ByAgentRow(props: { stats: AgentApprovalStats; href: string | null }) {
  const s = props.stats;
  const settled = s.approved + s.rejected + s.missed;
  const pct = (n: number) => settled > 0 ? `${(n / settled) * 100}%` : '0%';
  const slow = s.medianReplyMs !== undefined && s.medianReplyMs >= SLOW_REPLY_MS;

  const inner = (
    <>
      <span class="agent-who">
        <AgentAvatar name={s.name} size="sm" />
        <span class="appr-agent-text">
          <span class="agent-name">{s.name}</span>
          <span class="appr-agent-project">{s.project}</span>
        </span>
      </span>
      <span class="agent-asked mono">{s.asked}</span>
      <span class="agent-ratio">
        <span class="ratio" aria-hidden="true">
          {s.approved > 0 && <i class="ok" style={{ width: pct(s.approved) }}></i>}
          {s.rejected > 0 && <i class="no" style={{ width: pct(s.rejected) }}></i>}
          {s.missed > 0 && <i class="miss" style={{ width: pct(s.missed) }}></i>}
        </span>
        <span class="agent-ratio-counts mono">
          {s.approved} · <span class={s.rejected > 0 ? 'warn' : ''}>{s.rejected}</span> · <span class={s.missed > 0 ? 'bad' : ''}>{s.missed}</span>
        </span>
      </span>
      <span class={`agent-median mono${slow ? ' bad' : ''}`}>{s.medianReplyMs !== undefined ? formatReplyDuration(s.medianReplyMs) : '—'}</span>
      <span class={`agent-waiting mono${s.waitingNow > 0 ? ' live' : ''}`}>{s.waitingNow > 0 ? s.waitingNow : '—'}</span>
      <span class="agent-last mono" title={formatApprovalTime(s.lastAskedAt)}>{s.lastAskedAt !== undefined ? formatRelativeTime(s.lastAskedAt) : '—'}</span>
    </>
  );

  return props.href
    ? <a class="agent-row" href={props.href}>{inner}</a>
    : <div class="agent-row">{inner}</div>;
}

/** Below this the page shows the list alone and a row opens the run page. */
const SPLIT_MIN_WIDTH = 980;

export default function ApprovalsList() {
  const location = useLocation();
  const days = location.query.days || undefined;
  const project = location.query.project || undefined;
  const view = viewFrom(location.query.view);
  const window_ = windowFrom(days);

  useTitle(pageTitle('Approvals'));

  const key = `approvals:${days ?? ''}:${project ?? ''}`;
  const [streamData, setStreamData] = useState<ApprovalsListPayload | null>(null);
  const [streamError, setStreamError] = useState<Error | null>(null);
  const [streamFallback, setStreamFallback] = useState(false);
  const [showAllDecided, setShowAllDecided] = useState(false);
  const [jumpTo, setJumpTo] = useState<string | null>(null);
  const [pageRef, pageWidth] = useElementWidth((typeof window === 'undefined' ? 1440 : window.innerWidth) - 240);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const lastIndex = useRef(0);

  useEffect(() => {
    setStreamData(null);
    setStreamError(null);
    setStreamFallback(false);
    setShowAllDecided(false);
  }, [key]);

  const fetched = useFetch(
    key,
    () => fetchApprovals({ days, project }),
    streamFallback ? { refreshMs: 10_000 } : {}
  );
  // Approvals name their agent by absolute path; the agent hub and the run
  // endpoint want the scope-relative one. Loaded once, never refreshed: the
  // agent roster does not move while a reviewer clears a queue.
  const agents = useFetch('approvals-agents', () => fetchAgents(), {});

  useEffect(() => {
    if (streamFallback) fetched.refetch();
  }, [streamFallback, fetched.refetch]);

  useApprovalsStream({
    days,
    project,
    enabled: !streamFallback,
    onData: (payload) => {
      setStreamData(payload);
      setStreamError(null);
    },
    onError: setStreamError,
    onFallback: () => setStreamFallback(true),
  });

  const data = streamFallback ? (fetched.data ?? streamData) : (streamData ?? fetched.data);
  const error = fetched.error ?? (!data ? streamError : null);
  const loading = fetched.loading && !data;
  const pending = data?.buckets.pending ?? [];
  const totalPending = pending.length;
  // Age pills tick once a minute; nothing on this page needs seconds.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (totalPending === 0) return;
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [totalPending]);

  const multiProject = data?.multiProject ?? false;
  const settled = useMemo(
    () => [...(data?.buckets.completed ?? []), ...(data?.buckets.expired ?? [])]
      .sort((a, b) => (b.decisionAt ?? b.expiresAt ?? 0) - (a.decisionAt ?? a.expiresAt ?? 0)),
    [data],
  );
  const allRows = useMemo(() => [...pending, ...settled], [pending, settled]);
  const stats = useMemo(() => agentApprovalStats(allRows), [allRows]);
  const statsIndex = useMemo(() => statsByKey(stats), [stats]);
  const runPathFor = useMemo(() => agentRunPathResolver(agents.data?.agents ?? []), [agents.data]);
  const stillPending = useMemo(() => pendingSessionIds(pending), [pending]);
  const groups = useMemo(() => groupPendingByAgent(pending, 'stalest'), [pending]);
  // A commented gate that produced a fresh gate for the same session points at
  // the group holding it, rather than claiming the run merely finished.
  const anchorBySession = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of groups) {
      for (const row of group.rows) map.set(`${row.project}:${row.sessionId}`, pendingGroupId(group));
    }
    return map;
  }, [groups]);

  const head = useMemo(() => pendingHeadline(pending, now), [pending, now]);
  const decidedWeek = useMemo(() => decidedThisWeek(settled, now), [settled, now]);
  const projects = useMemo(() => [...new Set(allRows.map((r) => r.project))].sort(), [allRows]);
  // The inbox reads top to bottom in the order the bands show it, and keeps
  // one gate open beside the list. When that gate is decided it leaves the
  // list, and the one that took its place opens.
  const ordered = useMemo(() => groups.flatMap((group) => group.rows), [groups]);
  const rowKey = (row: ApprovalRow) => `${row.project}:${row.sessionId}`;
  const split = view === 'waiting' && totalPending > 0 && pageWidth >= SPLIT_MIN_WIDTH;
  const foundIndex = openKey === null ? -1 : ordered.findIndex((row) => rowKey(row) === openKey);
  const openIndex = ordered.length === 0 ? -1 : foundIndex >= 0 ? foundIndex : Math.min(lastIndex.current, ordered.length - 1);
  const openRow = openIndex >= 0 ? ordered[openIndex] : undefined;
  useEffect(() => { if (openIndex >= 0) lastIndex.current = openIndex; }, [openIndex]);
  // Whatever is open stays open: only a click, j or k moves the pane. Without
  // this, a run coming back with a new draft pulled the pane to itself and
  // threw away what was being typed on another one.
  const openRowKey = split && openRow ? rowKey(openRow) : null;
  useEffect(() => { if (openRowKey !== null) setOpenKey(openRowKey); }, [openRowKey]);
  useEffect(() => {
    if (!split) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      const step = event.key === 'j' ? 1 : event.key === 'k' ? -1 : 0;
      if (step === 0) return;
      const next = ordered[openIndex + step];
      if (!next) return;
      event.preventDefault();
      setOpenKey(rowKey(next));
      document.querySelector(`[data-approval-item="${CSS.escape(rowKey(next))}"]`)?.scrollIntoView({ block: 'nearest' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [split, ordered, openIndex]);

  const setQuery = (patch: Record<string, string | undefined>) => {
    const params = new URLSearchParams();
    const next = { days, project, view: view === 'waiting' ? undefined : view, ...patch };
    for (const [k, v] of Object.entries(next)) if (v) params.set(k, v);
    const query = params.toString();
    location.route(query ? `/approvals?${query}` : '/approvals');
  };

  // "revised · waiting on you" lives on the After tab but points at a card on
  // the Waiting tab: switch tabs, then scroll once the card is on the page.
  const onJump = (anchor: string) => {
    setJumpTo(anchor);
    setQuery({ view: undefined });
  };
  useEffect(() => {
    if (!jumpTo || view !== 'waiting') return;
    document.getElementById(jumpTo)?.scrollIntoView({ block: 'start' });
    setJumpTo(null);
  }, [jumpTo, view]);

  // The list is the source of truth for the app-icon badge: opening it (or
  // watching it live) corrects whatever count pushes left behind.
  useEffect(() => {
    if (data) syncAppBadge(totalPending);
  }, [data, totalPending]);

  const visibleDecided = showAllDecided ? settled : settled.slice(0, DECIDED_FOLD);
  const hiddenDecided = settled.length - visibleDecided.length;

  const periodSwitch = (
    <span class="appr-period" role="group" aria-label="Time window">
      {WINDOWS.map((w) => (
        <button
          key={w.id}
          type="button"
          class={`appr-period-btn${window_ === w.id ? ' is-active' : ''}`}
          aria-pressed={window_ === w.id}
          onClick={() => setQuery({ days: w.id === '30' ? undefined : w.id })}
        >{w.label}</button>
      ))}
    </span>
  );
  const projectFilter = multiProject && projects.length > 1 && (
    <select
      class="appr-project-filter"
      aria-label={term('project')}
      value={project ?? ''}
      onChange={(e) => setQuery({ project: (e.currentTarget as HTMLSelectElement).value || undefined })}
    >
      <option value="">All {term('project', 2)}</option>
      {projects.map((p) => <option key={p} value={p}>{p}</option>)}
    </select>
  );

  // The oldest wait rides in the subtitle too: a phone has no room for the
  // Right now card beside the list.
  const subtitle = data
    ? (totalPending > 0
      ? `${totalPending} waiting on you${head.oldestMs !== undefined ? ` · oldest ${formatCompactAge(head.oldestMs)}` : ''}`
      : 'nothing waiting on you')
    : undefined;
  const filterCount = (window_ !== '30' ? 1 : 0) + (project ? 1 : 0);

  return (
    <div class={`page-approvals${split ? ' is-split' : ''}`} ref={pageRef}>
      <PageHead title="Approvals" subtitle={subtitle} actions={<PushBell category="approvals" />} />
      <PageTabs
        label="Approvals"
        active={view}
        onSelect={(id) => setQuery({ view: id === 'waiting' ? undefined : id })}
        tabs={[
          { id: 'waiting', label: 'Waiting on you', count: data ? totalPending : undefined, tone: 'waiting' },
          { id: 'after', label: 'After your call', count: data ? settled.length : undefined, tone: 'done' },
          { id: 'agents', label: 'By agent', count: data ? stats.length : undefined, tone: 'neutral' },
        ]}
        end={<FilterSheet count={filterCount} popover>{periodSwitch}{projectFilter}</FilterSheet>}
      />

      <PageWell class="appr-well">
        {(error || (data && data.errors.length > 0) || (loading && !data)) && (
          <div class="appr-notices">
            {error && <InlineError>Failed to load approvals: {error.message}</InlineError>}
            {data && data.errors.length > 0 && (
              <InlineError>
                Some {term('project', 2)} failed to load:
                <ul>{data.errors.map((e) => <li key={e.projectId}>{e.projectId}: {e.message}</li>)}</ul>
              </InlineError>
            )}
            {loading && !data && <Loading label="Loading approvals…" rows={6} />}
          </div>
        )}

        {data && view === 'waiting' && (
          totalPending === 0
            ? <Card class="appr-empty-card"><p class="appr-empty">Nothing waiting on you.{decidedWeek > 0 ? ` You decided ${decidedWeek} this week.` : ''}</p></Card>
            : (
              <div class="appr-split">
                <div class="appr-inbox">
                  {groups.map((group) => {
                    const stat = statsIndex.get(group.key);
                    const runPath = runPathFor(group.project, group.agentFilePath);
                    return (
                      <section class="appr-group" key={group.key} id={pendingGroupId(group)}>
                        <h2 class="appr-band" title={stat ? recordSentence(stat, window_) : undefined}>
                          <span class="appr-band-name">{group.name}</span>
                          <span class="appr-band-count">{group.rows.length}</span>
                          {runPath && <a class="appr-band-link" href={agentDetailHref(group.project, runPath)}>Open agent</a>}
                        </h2>
                        {group.rows.map((row) => (
                          <PendingApprovalItem
                            key={rowKey(row)}
                            row={row}
                            now={now}
                            selected={split && openRow !== undefined && rowKey(openRow) === rowKey(row)}
                            onSelect={split ? (event) => {
                              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                              event.preventDefault();
                              // The router routes every same-origin anchor click it sees, handled or not.
                              event.stopPropagation();
                              setOpenKey(rowKey(row));
                            } : undefined}
                          />
                        ))}
                      </section>
                    );
                  })}
                </div>
                {/* The run page itself, the same one a row opens on a phone: the
                    thread, the options and the decision bar live there, so the
                    list never decides anything on its own. */}
                {split && openRow && (
                  <iframe
                    key={rowKey(openRow)}
                    class="appr-pane"
                    src={withPanelQuery(approvalHref(openRow))}
                    title={`${displayAgentName(openRow.agentName, openRow.agentFilePath, openRow.agentId)}: review and decide`}
                  />
                )}
              </div>
            )
        )}

        {data && view === 'after' && (
          <Card
            class="appr-table-card"
            title="After your call"
            count={settled.length}
            meta={<span>newest first · {windowLabel(window_)}</span>}
          >
            {settled.length === 0
              ? <p class="appr-empty">No decisions in this window.</p>
              : (
                <div class="appr-table">
                  <div class="appr-head-row" aria-hidden="true">
                    <span>Your call</span><span>Agent</span><span>What was asked</span><span>Decided</span><span>What happened next</span>
                  </div>
                  {visibleDecided.map((row) => {
                    const anchor = stillPending.has(`${row.project}:${row.sessionId}`)
                      ? anchorBySession.get(`${row.project}:${row.sessionId}`)
                      : undefined;
                    return (
                      <DecidedRow
                        key={`${row.project}:${row.sessionId}:${row.status}`}
                        row={row}
                        multiProject={multiProject}
                        outcome={approvalOutcome(row, { now, revisedAnchor: anchor })}
                        agentPath={runPathFor(row.project, row.agentFilePath) ?? row.agentFilePath}
                        onJump={onJump}
                      />
                    );
                  })}
                  {hiddenDecided > 0 && (
                    <button type="button" class="appr-more" onClick={() => setShowAllDecided(true)}>{hiddenDecided} more →</button>
                  )}
                </div>
              )}
          </Card>
        )}

        {data && view === 'agents' && (
          <Card
            class="appr-table-card"
            title="By agent"
            count={stats.length}
            meta={<span>who asks most, and what you tend to say · {windowLabel(window_)}</span>}
          >
            {stats.length === 0
              ? <p class="appr-empty">No agent asked in this window.</p>
              : (
                <div class="agent-table">
                  <div class="agent-head-row" aria-hidden="true">
                    <span>Agent</span><span>Asked</span><span>Approved · rejected · missed</span><span>Your median reply</span><span>Waiting now</span><span>Last asked</span>
                  </div>
                  {stats.map((s) => {
                    const runPath = runPathFor(s.project, s.agentFilePath);
                    return <ByAgentRow key={s.key} stats={s} href={runPath ? agentDetailHref(s.project, runPath) : null} />;
                  })}
                </div>
              )}
          </Card>
        )}

        {data && !split && <footer class="appr-footer">{streamFallback ? 'auto-refreshes every 10s' : 'live updates'}</footer>}
      </PageWell>
    </div>
  );
}
