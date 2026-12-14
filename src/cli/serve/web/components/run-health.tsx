import { activeDuration } from '../../../../session/timing';
import type { SessionRow } from '../lib/api';
import { formatApprovalTime, formatRelativeTime, displayStatusLabel, runTone } from '../lib/format';
import { formatApproximateDuration } from '../../../../utils/duration';
import { StatusPill, type Tone } from './page-chrome';

/** Run-health visuals shared by the agents list and the schedules page. */

/**
 * "Last run" health cell: status dot + relative time, linking to the session.
 * A live session gets the pulsing dot; ended states carry their label so the
 * signal never rides on color alone.
 */
export function LastRunCell({ session }: { session: SessionRow | undefined }) {
  if (!session) return <span class="muted">—</span>;
  const label = displayStatusLabel(session.status, session.errorCode, session.errorCause);
  const tone = runTone(session.status);
  const at = session.updatedAt || session.createdAt;
  const text = tone === 'running' ? 'running now'
    : tone === 'ok' ? formatRelativeTime(at)
      : tone === 'waiting' ? `waiting · ${formatRelativeTime(at)}`
        : `${label} · ${formatRelativeTime(at)}`;
  return (
    <a
      class={`lastrun ${tone}`}
      href={`/sessions/${encodeURIComponent(session.sessionId)}?project=${encodeURIComponent(session.project)}`}
      title={`${label} · ${formatApprovalTime(at)}`}
      // Narrow screens hide the text and leave only the aria-hidden dot, so
      // the name must not depend on the link's subtree.
      aria-label={`Last run ${text}`}
    >
      <span class={`lastrun-dot ${tone}`} aria-hidden="true"></span>
      <span class="lastrun-text">{text}</span>
    </a>
  );
}

const RUNSPARK_LIMIT = 12;
const RUNSPARK_MAX_PX = 16;

/**
 * Per-agent run history strip: one bar per recent run, oldest first, height by
 * duration and color by outcome. Supplementary to the last-run text beside it,
 * so per-bar detail stays on hover; the aggregate lives in the aria-label.
 */
export function RunHistorySpark({ runs, limit = RUNSPARK_LIMIT }: { runs: SessionRow[]; limit?: number }) {
  if (runs.length === 0) return null;
  const shown = runs.slice(0, limit).reverse();
  const durations = shown.map((s) => activeDuration(s.timing));
  const max = Math.max(1, ...durations.map(value => value ?? 0));
  const failed = shown.filter((s) => runTone(s.status) === 'failed').length;
  return (
    <span
      class="runspark"
      role="img"
      aria-label={`Last ${shown.length} run${shown.length === 1 ? '' : 's'}${failed > 0 ? `, ${failed} failed` : ''}`}
    >
      {shown.map((s, i) => (
        <span
          key={s.sessionId}
          class={`runspark-bar ${runTone(s.status)}`}
          style={{ height: `${Math.max(3, Math.round(((durations[i] ?? 0) / max) * RUNSPARK_MAX_PX))}px` }}
          title={`${displayStatusLabel(s.status, s.errorCode, s.errorCause)} · ${formatRelativeTime(s.createdAt)} · ${durations[i] === null ? 'Active time unavailable' : `${formatApproximateDuration(durations[i]!)} active`}`}
        ></span>
      ))}
    </span>
  );
}


/** A run's state in the redesign's four tones: done runs stay quiet. */
export function runStatusTone(status: string): Tone {
  const tone = runTone(status);
  return tone === 'ok' ? 'done' : tone;
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** The word a status pill shows for a run: what happened, never colour alone. */
export function runStatusWord(session: SessionRow): string {
  const tone = runStatusTone(session.status);
  if (tone === 'running') return 'Running';
  if (tone === 'waiting') return 'Waiting on you';
  if (tone === 'done') return 'Done';
  return capitalize(displayStatusLabel(session.status, session.errorCode, session.errorCause));
}

function sessionHref(session: SessionRow): string {
  return `/sessions/${encodeURIComponent(session.sessionId)}?project=${encodeURIComponent(session.project)}`;
}

/**
 * The last run as a status pill and its age, linking to that run. Running
 * runs read "now"; an agent that never ran says so instead of a dash.
 */
export function LastRunStatus({ session }: { session: SessionRow | undefined }) {
  if (!session) return <span class="last-run-status is-never">Never run</span>;
  const tone = runStatusTone(session.status);
  const at = session.updatedAt || session.createdAt;
  const word = runStatusWord(session);
  const age = tone === 'running' ? 'now' : formatRelativeTime(at);
  return (
    <a class="last-run-status" href={sessionHref(session)} title={`${word} · ${formatApprovalTime(at)}`} aria-label={`Last run: ${word}, ${age}`}>
      <StatusPill tone={word === 'Incomplete' ? 'incomplete' : tone}>{word}</StatusPill>
      <span class="last-run-age">{age}</span>
    </a>
  );
}

/**
 * Recent runs as even bars, oldest first, in the run-bars look: quiet grey
 * when done, colour when a run needs a look. Each bar names its run on hover.
 */
export function RecentRunBars({ runs, limit = RUNSPARK_LIMIT }: { runs: SessionRow[]; limit?: number }) {
  if (runs.length === 0) return null;
  const shown = runs.slice(0, limit).reverse();
  const failed = shown.filter((s) => runStatusTone(s.status) === 'failed').length;
  return (
    <span
      class="run-bars"
      role="img"
      aria-label={`Last ${shown.length} run${shown.length === 1 ? '' : 's'}${failed > 0 ? `, ${failed} failed` : ''}`}
    >
      {shown.map((s) => (
        <i
          key={s.sessionId}
          class={`tone-${runStatusTone(s.status)}`}
          title={`${displayStatusLabel(s.status, s.errorCode, s.errorCause)} · ${formatRelativeTime(s.createdAt)}`}
        />
      ))}
    </span>
  );
}
