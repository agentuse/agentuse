import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { SerializedSchedule } from '../../../../scheduler';
import type { AutoPausedSchedule, HeldSchedule, SessionRow } from '../lib/api';
import { fetchSchedules, fetchSessions, setAgentSchedulePaused } from '../lib/api';
import { useFetch } from '../hooks/use-fetch';
import { useElementWidth } from '../hooks/use-element-width';
import { useTitle } from '../hooks/use-title';
import { useRunAgent } from '../hooks/use-run-agent';
import { Loading } from '../components/loading';
import { RunHistorySpark } from '../components/run-health';
import { MenuPopover } from '../components/menu-popover';
import { AgentAvatar, Card, PageHead, PageTabs, PageWell, StatusPill, type PageTab, type Tone } from '../components/page-chrome';
import { displayStatusLabel, formatApprovalTime, formatRelativeTime, isRunningStatus, runTone } from '../lib/format';
import { pageTitle } from '../lib/brand';
import { agentDetailHref } from '../lib/links';
import { term } from '../lib/terms';
import { InlineError } from '../components/error-banner';

type Filter = 'all' | 'healthy' | 'attention' | 'running' | 'paused';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** Above this many firings in 24h a schedule is named above the timeline instead of drawn on it. */
const DENSE_UPCOMING = 12;
const SPARK_BARS = 12;
const TIMELINE_ROWS = 4;
const TIMELINE_ROW_PX = 22;
const LABEL_CHAR_PX = 6.6;
const LABEL_GAP_PX = 12;

function dayLabel(ms: number): string {
  return new Date(ms).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}
function clockLabel(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
}
/** "in 12m", "in 1h 05m", "in 3d 18h": the countdown beside the absolute time. */
export function formatUntil(ms: number, now: number = Date.now()): string {
  const diff = Math.max(0, ms - now);
  const min = Math.round(diff / 60_000);
  if (min < 1) return 'now';
  if (min < 60) return `in ${min}m`;
  const hr = Math.floor(min / 60);
  const rem = min % 60;
  if (hr < 24) return rem ? `in ${hr}h ${String(rem).padStart(2, '0')}m` : `in ${hr}h`;
  const day = Math.floor(hr / 24);
  const remHr = hr % 24;
  return remHr ? `in ${day}d ${remHr}h` : `in ${day}d`;
}
function formatDelay(ms: number): string {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m}m ${String(s).padStart(2, '0')}s` : `${m}m`;
}
function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function scheduleKey(s: { projectId: string; agentPath: string }): string {
  return `${s.projectId}::${s.agentPath}`;
}
function scheduleName(s: SerializedSchedule): string {
  return s.agentName || s.agentPath.replace(/\.agentuse$/, '');
}
function sessionHref(sessionId: string, projectId: string): string {
  return `/sessions/${encodeURIComponent(sessionId)}?project=${encodeURIComponent(projectId)}`;
}

/**
 * Map each schedule to its recent sessions. A session names its agent by
 * absolute file path; the schedule by project-relative path, so match by
 * suffix inside the same project and keep the longest match when one path
 * is a suffix of another (`x/a.agentuse` vs `a.agentuse`).
 */
export function scheduleRunFinder(schedules: SerializedSchedule[], sessions: SessionRow[]): (s: SerializedSchedule) => SessionRow[] {
  const byProject = new Map<string, SerializedSchedule[]>();
  for (const s of schedules) {
    const list = byProject.get(s.projectId);
    if (list) list.push(s);
    else byProject.set(s.projectId, [s]);
  }
  const runs = new Map<string, SessionRow[]>();
  for (const session of sessions) {
    const filePath = session.agent.filePath;
    if (!filePath) continue;
    let owner: SerializedSchedule | undefined;
    for (const s of byProject.get(session.project) ?? []) {
      if (filePath !== s.agentPath && !filePath.endsWith(`/${s.agentPath}`)) continue;
      if (!owner || s.agentPath.length > owner.agentPath.length) owner = s;
    }
    if (!owner) continue;
    const key = scheduleKey(owner);
    const list = runs.get(key);
    if (list) list.push(session);
    else runs.set(key, [session]);
  }
  for (const list of runs.values()) list.sort((a, b) => b.createdAt - a.createdAt);
  const empty: SessionRow[] = [];
  return (s) => runs.get(scheduleKey(s)) ?? empty;
}

/** A schedule's most recent run (session or scheduler record) failed. */
function lastRunFailed(schedule: SerializedSchedule, last: SessionRow | undefined): boolean {
  if (last) return runTone(last.status) === 'failed';
  return schedule.lastResult ? !schedule.lastResult.success : false;
}

function PlayIcon() {
  return (
    <svg class="sched-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M5 3.5v9a.75.75 0 0 0 1.14.64l7.25-4.5a.75.75 0 0 0 0-1.28l-7.25-4.5A.75.75 0 0 0 5 3.5Z" />
    </svg>
  );
}
function PauseIcon() {
  return (
    <svg class="sched-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <rect x="4" y="3" width="3" height="10" rx="0.8" />
      <rect x="9" y="3" width="3" height="10" rx="0.8" />
    </svg>
  );
}

interface TimelineLabel { left: number; width: number; row: number; x: number; text: string; title: string }

/** Lay labels into rows above the axis, earliest first, dropping any that
 *  would overprint every row (its dot still shows, with a tooltip). */
function layoutLabels(items: Array<{ x: number; text: string; title: string }>, width: number, nowLabelPx: number): TimelineLabel[] {
  const rowEnds = Array.from({ length: TIMELINE_ROWS }, (_, row) => (row === 0 ? nowLabelPx : -Infinity));
  const placed: TimelineLabel[] = [];
  for (const item of items) {
    const w = Math.ceil(item.text.length * LABEL_CHAR_PX);
    if (w > width) continue;
    const left = Math.min(Math.max(0, item.x - w / 2), width - w);
    const row = rowEnds.findIndex((end) => left >= end + LABEL_GAP_PX);
    if (row === -1) continue;
    rowEnds[row] = left + w;
    placed.push({ left, width: w, row, x: item.x, text: item.text, title: item.title });
  }
  return placed;
}

/**
 * The next 24 hours as a line: one dot per upcoming firing, labelled where
 * there is room, so pile-ups and failing crons show before any row is read.
 * Schedules firing more than DENSE_UPCOMING times a day would bury the rest,
 * so they are named in the card head instead of drawn.
 */
function Timeline(props: { schedules: SerializedSchedule[]; failed: Set<string>; held: Set<string>; now: number; zone: string }) {
  const { schedules, failed, held, now } = props;
  const trackRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    setWidth(el.clientWidth);
    return () => observer.disconnect();
  }, []);

  const xOf = (ms: number) => ((ms - now) / DAY_MS) * width;
  const inWindow = (ms: number) => Number.isFinite(ms) && ms >= now && ms <= now + DAY_MS;

  const ticks: number[] = [];
  const first = new Date(now);
  first.setMinutes(0, 0, 0);
  first.setHours(first.getHours() + 1);
  for (let t = first.getTime(); t < now + DAY_MS; t += HOUR_MS) {
    if (new Date(t).getHours() % 3 === 0) ticks.push(t);
  }

  let total = 0;
  const dense: SerializedSchedule[] = [];
  const dots: Array<{ ms: number; tone: Tone; title: string }> = [];
  const firstByMinute = new Map<number, string[]>();
  for (const s of schedules) {
    const times = s.upcoming.map((iso) => Date.parse(iso)).filter(inWindow);
    total += times.length;
    if (s.upcoming.length > DENSE_UPCOMING) { dense.push(s); continue; }
    const tone: Tone = failed.has(s.id) ? 'failed' : held.has(s.id) ? 'waiting' : 'running';
    const name = scheduleName(s);
    for (const ms of times) dots.push({ ms, tone, title: `${clockLabel(ms)} · ${name}` });
    if (times.length > 0) {
      const minute = Math.floor(times[0]! / 60_000);
      const names = firstByMinute.get(minute);
      if (names) names.push(name);
      else firstByMinute.set(minute, [name]);
    }
  }
  const labelItems = [...firstByMinute.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([minute, names]) => {
      const ms = minute * 60_000;
      const more = names.length > 1 ? ` +${names.length - 1}` : '';
      return { x: xOf(ms), text: `${clockLabel(ms)} · ${names[0]}${more}`, title: names.join(', ') };
    });
  const nowText = `now ${clockLabel(now)}`;
  const labels = width > 0 ? layoutLabels(labelItems, width, Math.ceil(nowText.length * LABEL_CHAR_PX) + 8) : [];
  const axisTop = TIMELINE_ROWS * TIMELINE_ROW_PX + 12;

  const denseNote = dense.length === 0
    ? null
    : dense.length === 1
      ? `${scheduleName(dense[0]!)} runs ${dense[0]!.upcoming.length} times a day, so it isn't drawn here`
      : `${scheduleName(dense[0]!)} and ${dense.length - 1} more run over ${DENSE_UPCOMING} times a day, so they aren't drawn here`;

  return (
    <Card
      class="sched-timeline"
      title="Next 24 hours"
      count={`${total} run${total === 1 ? '' : 's'}`}
      meta={<>{denseNote && <span class="sched-timeline-dense" title={dense.map(scheduleName).join(', ')}>{denseNote}</span>}<span class="sched-timeline-zone">times in <code>{props.zone}</code></span></>}
    >
      <div class="sched-timeline-body">
        <div class="sched-timeline-track" ref={trackRef} style={{ height: `${axisTop + 30}px`, '--axis-top': `${axisTop}px` }} aria-label="Runs in the next 24 hours" role="img">
          <span class="sched-timeline-axis" aria-hidden="true" />
          <span class="sched-timeline-now" aria-hidden="true"><span>{nowText}</span></span>
          {width > 0 && ticks.map((t) => (
            <span key={t} class="sched-timeline-tick" style={{ left: `${xOf(t)}px` }} aria-hidden="true"><span>{clockLabel(t)}</span></span>
          ))}
          {width > 0 && labels.map((l) => (
            <span key={`${l.row}:${l.text}`} aria-hidden="true">
              <span class="sched-timeline-leader" style={{ left: `${l.x}px`, top: `${l.row * TIMELINE_ROW_PX + 18}px` }} />
              <span class="sched-timeline-label" style={{ left: `${l.left}px`, top: `${l.row * TIMELINE_ROW_PX}px`, width: `${l.width}px` }} title={l.title}>{l.text}</span>
            </span>
          ))}
          {width > 0 && dots.map((d, i) => (
            <span key={i} class={`sched-timeline-dot tone-${d.tone}`} style={{ left: `${xOf(d.ms)}px` }} title={d.title} />
          ))}
        </div>
      </div>
    </Card>
  );
}

/** The last run as a pill and a time, linking to its session. */
function LastResult(props: { schedule: SerializedSchedule; last: SessionRow | undefined }) {
  const { schedule, last } = props;
  if (last) {
    const tone = runTone(last.status);
    const at = last.updatedAt || last.createdAt;
    const label = displayStatusLabel(last.status, last.errorCode, last.errorCause);
    const pill: { tone: Tone; word: string } = tone === 'running'
      ? { tone: 'running', word: 'Running' }
      : tone === 'waiting'
        ? { tone: 'waiting', word: 'Waiting on you' }
        : tone === 'ok'
          ? { tone: 'done', word: 'Done' }
          : { tone: label === 'incomplete' ? 'incomplete' : 'failed', word: label.charAt(0).toUpperCase() + label.slice(1) };
    return (
      <a class="sched-result" href={sessionHref(last.sessionId, last.project)} title={`${label} · ${formatApprovalTime(at)}`}>
        <StatusPill tone={pill.tone}>{pill.word}</StatusPill>
        {tone !== 'running' && <span class="sched-result-when">{formatRelativeTime(at)}</span>}
      </a>
    );
  }
  // The scheduler's own record when no session matched (older runs pruned from
  // the 30-day window, or an agent moved since).
  if (schedule.lastRun) {
    const at = Date.parse(schedule.lastRun);
    const ok = schedule.lastResult ? schedule.lastResult.success : true;
    const inner = (
      <>
        <StatusPill tone={ok ? 'done' : 'failed'}>{ok ? 'Done' : 'Failed'}</StatusPill>
        <span class="sched-result-when">{formatRelativeTime(at)}</span>
      </>
    );
    return schedule.lastResult?.sessionId
      ? <a class="sched-result" href={sessionHref(schedule.lastResult.sessionId, schedule.projectId)} title={formatApprovalTime(at)}>{inner}</a>
      : <span class="sched-result" title={formatApprovalTime(at)}>{inner}</span>;
  }
  return <span class="sched-result-never">never ran</span>;
}

function ScheduleRow(props: {
  schedule: SerializedSchedule;
  runs: SessionRow[];
  /** Set when the daemon paused this schedule after the same failure twice. */
  autoPause?: AutoPausedSchedule | undefined;
  /** Set when its last fire was held because its approvals piled up. */
  held?: HeldSchedule | undefined;
  multiProject: boolean;
  now: number;
  onToggled: () => void;
}) {
  const { schedule, runs, multiProject, now } = props;
  const last = runs[0];
  const serverPaused = schedule.enabled === false || !schedule.nextRun;
  // Pause and Resume show at once; the daemon's answer, or its refusal, wins.
  const [pendingPaused, setPendingPaused] = useState<boolean | null>(null);
  useEffect(() => { setPendingPaused(null); }, [serverPaused]);
  const paused = pendingPaused ?? serverPaused;
  const autoPause = paused ? props.autoPause : undefined;
  const held = paused ? undefined : props.held;
  const { run, busy: runBusy, error: runError } = useRunAgent(schedule.agentPath, schedule.projectId);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [pauseError, setPauseError] = useState<string | null>(null);

  const togglePause = async () => {
    if (pauseBusy) return;
    const target = !paused;
    setPauseBusy(true);
    setPauseError(null);
    setPendingPaused(target);
    try {
      await setAgentSchedulePaused(schedule.projectId, schedule.agentPath, target);
      props.onToggled();
    } catch (error) {
      setPendingPaused(null);
      setPauseError((error as Error).message);
    } finally {
      setPauseBusy(false);
    }
  };

  const next = schedule.nextRun ? Date.parse(schedule.nextRun) : NaN;
  const stagger = schedule.jitterMs > 0 ? `stagger +${formatDelay(schedule.jitterMs)}` : '';
  const failed = lastRunFailed(schedule, last);
  const errorText = failed ? (last?.errorMessage || schedule.lastResult?.error || null) : null;
  const failedSessionId = last?.sessionId ?? schedule.lastResult?.sessionId;
  const running = isRunningStatus(last?.status);
  const name = scheduleName(schedule);
  const agentHref = agentDetailHref(schedule.projectId, schedule.agentPath);
  const lastSessionHref = last ? sessionHref(last.sessionId, last.project) : (failedSessionId ? sessionHref(failedSessionId, schedule.projectId) : null);

  const main: 'resume' | 'approvals' | 'session' | 'run' = paused
    ? 'resume'
    : held
      ? 'approvals'
      : (running || failed) && lastSessionHref
        ? 'session'
        : 'run';
  const runLabel = runBusy ? 'Starting…' : 'Run now';

  return (
    <div class={`sched-row${paused ? ' is-paused' : ''}${failed ? ' is-failed' : ''}${running ? ' is-running' : ''}`}>
      <div class="sched-main">
        <div class="sched-when">
          {paused || Number.isNaN(next)
            ? <><div class="sched-time is-dim">—</div><div class={`sched-until${autoPause ? ' is-auto' : ''}`}>{!paused ? 'resuming' : autoPause ? 'paused itself' : 'paused'}</div></>
            : <>
              <div class="sched-time">{clockLabel(next)}</div>
              <div class={`sched-until${next - now < HOUR_MS ? ' is-soon' : ''}`}>{formatUntil(next, now)}</div>
            </>}
        </div>
        <div class="sched-agent">
          <AgentAvatar name={name} size="sm" />
          <div class="sched-agent-text">
            <a class="sched-agent-name" href={agentHref}>{name}</a>
            <div class="sched-agent-where" title={`${schedule.projectId} · ${schedule.agentPath}`}>{multiProject ? schedule.projectId : schedule.agentPath}</div>
          </div>
        </div>
        <div class="sched-cadence" title={`${schedule.expression} · ${schedule.timezone}${stagger ? ` · ${stagger}` : ''}`}>
          <div class="sched-human">{schedule.human}</div>
          <div class="sched-expr"><code>{schedule.expression}</code>{stagger && <span class="sched-stagger"> · {stagger}</span>}</div>
        </div>
        <div class="sched-runs">{runs.length > 0 ? <RunHistorySpark runs={runs} limit={SPARK_BARS} /> : <span class="sched-none">—</span>}</div>
        <div class="sched-last"><LastResult schedule={schedule} last={last} /></div>
        <div class="sched-actions">
          {main === 'resume' && (
            <button type="button" class="ui-btn is-small" disabled={pauseBusy} aria-pressed={true} onClick={() => void togglePause()} title={pauseError ?? 'Paused · resume this schedule'}>
              <PlayIcon />Resume
            </button>
          )}
          {main === 'approvals' && <a class="ui-btn is-small" href="/approvals">Review approvals</a>}
          {main === 'session' && lastSessionHref && <a class="ui-btn is-small" href={lastSessionHref}>Open session</a>}
          {main === 'run' && (
            <button type="button" class="ui-btn is-small" disabled={runBusy} onClick={() => void run()} title={runError ?? 'Run this agent now and open its session'}>
              <PlayIcon />{runLabel}
            </button>
          )}
          <MenuPopover wrapClass="sched-menu" label={`More for ${name}`} triggerClass={(open) => `sched-menu-btn${open ? ' is-open' : ''}`}>
            {(close) => (
              <>
                {main !== 'run' && (
                  <button type="button" class="menu-item" role="menuitem" disabled={runBusy} onClick={() => { close(); void run(); }}>
                    <PlayIcon /><span>{runLabel}</span>
                  </button>
                )}
                <button type="button" class="menu-item" role="menuitem" disabled={pauseBusy} aria-pressed={paused} onClick={() => { close(); void togglePause(); }}>
                  {paused ? <PlayIcon /> : <PauseIcon />}<span>{paused ? 'Resume schedule' : 'Pause schedule'}</span>
                </button>
                {lastSessionHref && main !== 'session' && (
                  <a class="menu-item" role="menuitem" href={lastSessionHref} onClick={() => close()}><span>Open last run</span></a>
                )}
                <a class="menu-item" role="menuitem" href={agentHref} onClick={() => close()}><span>Open agent</span></a>
              </>
            )}
          </MenuPopover>
        </div>
      </div>
      {autoPause && (
        <div class="sched-note is-failed" role="note">
          <span class="sched-note-text">{autoPause.reason}. Paused {formatRelativeTime(autoPause.at)}; fix it, then resume.</span>
          <a class="sched-note-link" href={sessionHref(autoPause.sessionId, schedule.projectId)}>Open session</a>
        </div>
      )}
      {held && (
        <div class="sched-note is-waiting" role="note">
          <span class="sched-note-text">Run held {formatRelativeTime(held.at)}: {held.pending} approvals already waiting. It runs again once fewer than 3 are open.</span>
        </div>
      )}
      {failed && !autoPause && (
        <div class="sched-note is-failed" role="note">
          <span class="sched-note-text" title={errorText ?? undefined}>{errorText ?? 'Last run failed'}</span>
          <button type="button" class="sched-note-link" disabled={runBusy} onClick={() => void run()}>Retry now</button>
        </div>
      )}
      {(pauseError || (runError && main === 'run')) && (
        <div class="sched-note is-failed" role="alert"><span class="sched-note-text">{pauseError ?? runError}</span></div>
      )}
    </div>
  );
}

interface DayGroup { key: string; label: string; list: SerializedSchedule[] }

function groupByDay(list: SerializedSchedule[], now: number): DayGroup[] {
  const today = startOfDay(now);
  const groups = new Map<string, DayGroup>();
  const paused: SerializedSchedule[] = [];
  const sorted = [...list].sort((a, b) => (a.nextRun ? Date.parse(a.nextRun) : Infinity) - (b.nextRun ? Date.parse(b.nextRun) : Infinity));
  for (const s of sorted) {
    if (!s.nextRun) { paused.push(s); continue; }
    const day = Math.max(today, startOfDay(Date.parse(s.nextRun)));
    const key = String(day);
    const label = day === today
      ? `Today · ${dayLabel(day)}`
      : day < today + 2 * DAY_MS ? `Tomorrow · ${dayLabel(day)}` : dayLabel(day);
    const group = groups.get(key);
    if (group) group.list.push(s);
    else groups.set(key, { key, label, list: [s] });
  }
  const out = [...groups.values()];
  if (paused.length > 0) out.push({ key: 'paused', label: 'Paused', list: paused });
  return out;
}

export default function Schedules() {
  useTitle(pageTitle('Schedules'));
  const { data, error, loading, refetch } = useFetch('schedules', () => fetchSchedules(), { refreshMs: 30_000 });
  const sessions = useFetch('schedules-runs', () => fetchSessions({ window: '30d', detail: 'agents' }), { refreshMs: 30_000 });
  const [filter, setFilter] = useState<Filter>('all');
  const [project, setProject] = useState<string>('');
  const [pageRef, pageWidth] = useElementWidth((typeof window === 'undefined' ? 1440 : window.innerWidth) - 232);
  const pageSize = pageWidth < 800 ? 'narrow' : pageWidth < 1100 ? 'mid' : 'wide';

  const now = Date.now();
  const schedules = data?.schedules ?? [];
  const projects = useMemo(() => [...new Set(schedules.map((s) => s.projectId))].sort(), [schedules]);
  const multiProject = projects.length > 1;
  const runsFor = useMemo(() => scheduleRunFinder(schedules, sessions.data?.sessions ?? []), [schedules, sessions.data]);
  const autoPauseFor = (s: SerializedSchedule) => data?.autoPaused?.find((p) => p.project === s.projectId && p.path === s.agentPath);
  const heldFor = (s: SerializedSchedule) => data?.held?.find((h) => h.project === s.projectId && h.path === s.agentPath);

  const failedIds = new Set<string>();
  const heldIds = new Set<string>();
  const lookIds = new Set<string>();
  const runningIds = new Set<string>();
  for (const s of schedules) {
    const last = runsFor(s)[0];
    const paused = !s.nextRun;
    if (lastRunFailed(s, last)) failedIds.add(s.id);
    if (!paused && heldFor(s)) heldIds.add(s.id);
    if (failedIds.has(s.id) || heldIds.has(s.id) || (paused && autoPauseFor(s))) lookIds.add(s.id);
    if (isRunningStatus(last?.status)) runningIds.add(s.id);
  }

  const scoped = project ? schedules.filter((s) => s.projectId === project) : schedules;
  const matches: Record<Filter, (s: SerializedSchedule) => boolean> = {
    all: () => true,
    healthy: (s) => Boolean(s.nextRun) && !lookIds.has(s.id),
    attention: (s) => lookIds.has(s.id),
    running: (s) => runningIds.has(s.id),
    paused: (s) => !s.nextRun,
  };
  const countOf = (f: Filter) => scoped.filter(matches[f]).length;
  const visible = scoped.filter(matches[filter]);
  const groups = groupByDay(visible, now);

  // Times render in the viewer's local zone; name it once so a run at "09:00"
  // is not silently misread as the server's or the reader's other timezone.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const tabs: PageTab[] = [
    { id: 'all', label: 'All', count: countOf('all'), tone: 'neutral' },
    { id: 'healthy', label: 'Healthy', count: countOf('healthy'), tone: 'ok' },
    { id: 'attention', label: 'Needs a look', count: countOf('attention'), tone: 'waiting', title: 'Last run failed, a run was held for approvals, or the schedule paused itself' },
  ];
  const runningCount = countOf('running');
  if (runningCount > 0 || filter === 'running') tabs.push({ id: 'running', label: 'Running', count: runningCount, tone: 'running' });
  tabs.push({ id: 'paused', label: 'Paused', count: countOf('paused'), tone: 'quiet' });

  const projectFilter = multiProject && (
    <select class="sched-project-filter" aria-label={term('project')} value={project} onChange={(e) => setProject((e.currentTarget as HTMLSelectElement).value)}>
      <option value="">All {term('project', 2)}</option>
      {projects.map((p) => <option key={p} value={p}>{p}</option>)}
    </select>
  );

  const subtitle = data ? `${schedules.length} scheduled agent${schedules.length === 1 ? '' : 's'}` : undefined;

  return (
    <div class="page-schedules" ref={pageRef} data-size={pageSize}>
      <PageHead title="Schedules" subtitle={subtitle} />
      {schedules.length > 0 && (
        <PageTabs label="Filter schedules" tabs={tabs} active={filter} onSelect={(id) => setFilter(id as Filter)} end={projectFilter || undefined} />
      )}
      <PageWell class="sched-well">
        <div class="well-stack">
          {error && <InlineError>Failed to load schedules: {error.message}</InlineError>}
          {Object.entries(data?.stateErrors ?? {}).map(([projectId, message]) => (
            <InlineError key={projectId}>
              Schedules for {projectId} are not running: its schedule state could not be read ({message}). Fix or delete the file, then restart serve.
            </InlineError>
          ))}

          {schedules.length > 0 && (
            <Timeline schedules={scoped.filter((s) => s.nextRun)} failed={failedIds} held={heldIds} now={now} zone={zone} />
          )}

          {schedules.length > 0
            ? (visible.length > 0
              ? (
                <Card class="sched-table">
                  <div class="sched-head" aria-hidden="true">
                    <span>Next run</span><span>Agent</span><span>Cadence</span><span>Runs</span><span>Last result</span><span></span>
                  </div>
                  {groups.map((g) => (
                    <section class="sched-day" key={g.key}>
                      <h2 class="ui-section-label sched-day-label">{g.label}<span class="ui-section-note">{g.list.length}</span></h2>
                      {g.list.map((s) => (
                        <ScheduleRow key={s.id} schedule={s} runs={runsFor(s)} autoPause={autoPauseFor(s)} held={heldFor(s)} multiProject={multiProject} now={now} onToggled={refetch} />
                      ))}
                    </section>
                  ))}
                  <p class="sched-footnote">Stagger is the per-schedule delay added on top of the cron time so agents due on the same minute do not start together.</p>
                </Card>
              )
              : <Card><p class="sched-empty">Nothing matches this filter.</p></Card>)
            : (
              <Card>
                {loading && !data
                  ? <Loading label="Loading schedules…" rows={8} />
                  : <p class="sched-empty">No schedules yet. <a class="ui-link" href="/agents">Open an agent to add one</a></p>}
              </Card>
            )}
        </div>
      </PageWell>
    </div>
  );
}
