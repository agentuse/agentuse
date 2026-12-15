import type { ComponentChildren, VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useRoute } from 'preact-iso';
import { Play, RotateCw, Wrench } from 'lucide-preact';
import type { AgentDetailMeta, AgentDetailPayload, SessionRow, SessionsPayload } from '../lib/api';
import { fetchAgentDetail, fetchSchedules, fetchSessions, fetchStoreRows, setAgentSchedulePaused } from '../lib/api';
import { useFetch, type FetchState } from '../hooks/use-fetch';
import { useElementWidth } from '../hooks/use-element-width';
import { useTitle } from '../hooks/use-title';
import { useRunAgent } from '../hooks/use-run-agent';
import { useSmartBack } from '../hooks/use-smart-back';
import { Loading } from '../components/loading';
import { AgentLearningsPanel, StrandedLearningsBanner } from '../components/learnings-panel';
import { AgentRevisionLauncher, AgentRevisionsPanel, fetchRevisionHistory } from '../components/agent-revision';
import { RunCustomDialog } from '../components/run-custom-dialog';
import { MetricResults } from '../components/metric-results';
import { LogContent } from '../components/content';
import { ResultChips, isUnseenResultsRow } from '../components/session-results';
import { MenuPopover } from '../components/menu-popover';
import { humanizeMetric, formatApprovalTime, formatElapsedClock, displayStatusLabel, errorText, isEndedStatus } from '../lib/format';
import { pageTitle } from '../lib/brand';
import { termTitle } from '../lib/terms';
import { agentDetailViewState, type AgentDetailTab } from '../lib/links';
import { openRevisePanel } from '../lib/side-panel';
import { isExecutingSessionStatus, sessionOutcome } from '../../../../session/status';
import { activeDuration } from '../../../../session/timing';
import { Tabs } from '../components/tabs';
import { CopyButton } from '../components/copy-button';
import { BusyButton } from '../components/busy-button';
import { McpServersPanel } from '../components/mcp-servers-panel';
import { Card, FactList, PageHead, PageWell, RunBars, StatusPill, type Tone } from '../components/page-chrome';

/**
 * Split an `.agentuse` file into its YAML frontmatter and Markdown body.
 * Frontmatter is the block between a leading `---` line and the next `---`
 * line; everything after is the body. Returns `frontmatter: null` when the
 * file has no leading delimiter, so the whole source renders as body.
 */
function splitFrontmatter(source: string): { frontmatter: string | null; body: string } {
  const m = source.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { frontmatter: null, body: source };
  return { frontmatter: m[1], body: source.slice(m[0].length) };
}

/** Highlight a YAML scalar value: quoted strings, numbers, booleans, null. */
function yamlValue(raw: string): VNode {
  const v = raw.trim();
  let cls = 'yv-str';
  if (/^(true|false|null|~)$/i.test(v)) cls = 'yv-kw';
  else if (/^-?\d+(\.\d+)?$/.test(v)) cls = 'yv-num';
  else if (/^["'].*["']$/.test(v)) cls = 'yv-quote';
  const lead = raw.slice(0, raw.length - raw.trimStart().length);
  return <>{lead}<span class={cls}>{v}</span></>;
}

/**
 * Lightweight YAML highlighter for the frontmatter block — keys, list markers,
 * comments, and scalar values get distinct colors. Zero-dep and structure-
 * preserving (it never reflows the source), matching the hand-rolled markdown
 * renderer rather than pulling a parser into the browser bundle.
 */
function FrontmatterView(props: { yaml: string }) {
  const lines = props.yaml.split('\n');
  return (
    <pre class="source-pre source-frontmatter"><code>{lines.map((line, i) => {
      const nl = i < lines.length - 1 ? '\n' : '';
      const comment = line.match(/^(\s*)(#.*)$/);
      if (comment) return <span key={i}>{comment[1]}<span class="yc">{comment[2]}</span>{nl}</span>;
      const kv = line.match(/^(\s*)([\w.$-]+)(:)(\s*)(.*)$/);
      if (kv) {
        return <span key={i}>{kv[1]}<span class="yk">{kv[2]}</span>{kv[3]}{kv[4]}{kv[5] ? yamlValue(kv[5]) : ''}{nl}</span>;
      }
      const item = line.match(/^(\s*)(-)(\s+)(.*)$/);
      if (item) {
        const inner = item[4].match(/^([\w.$-]+)(:)(\s*)(.*)$/);
        return (
          <span key={i}>{item[1]}<span class="yd">{item[2]}</span>{item[3]}
            {inner ? <><span class="yk">{inner[1]}</span>{inner[2]}{inner[3]}{inner[4] ? yamlValue(inner[4]) : ''}</> : yamlValue(item[4])}{nl}</span>
        );
      }
      return <span key={i}>{line}{nl}</span>;
    })}</code></pre>
  );
}


/** project-relative path → the `?agent=` session-filter id (drops the extension). */
function agentIdFromPath(path: string): string {
  return path.replace(/\.agentuse$/, '');
}

export function firstAgentRunTutorialCopy(hasSchedule: boolean): { progress: string | null; action: 'Next' | 'Done' } {
  return hasSchedule
    ? { progress: '1 of 2', action: 'Next' }
    : { progress: null, action: 'Done' };
}

/** "a, b and c" for short capability lists. */
function joinNames(items: string[]): string {
  return items.length === 1 ? items[0] : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * Capability meta as plain sentences (#156): what a non-technical operator
 * reads first. Deliberately exhaustive over the access-granting fields so the
 * closing "Nothing else." is true; the raw chip grid stays one expand away.
 * Translate, don't hide.
 */
function capabilitySentences(meta: AgentDetailMeta, scheduleHuman: string | undefined, scheduleEnabled: boolean | undefined): string[] {
  const sentences: string[] = [];
  if (meta.filesystem && meta.filesystem.length > 0) {
    sentences.push(`Can ${joinNames(meta.filesystem)} files in its allowed folders.`);
  }
  if (typeof meta.bashCommands === 'number') {
    sentences.push(`Can run ${meta.bashCommands} approved command pattern${meta.bashCommands === 1 ? '' : 's'}.`);
  }
  if (meta.gated && meta.gated.length > 0) {
    sentences.push(`${meta.gated.length} command pattern${meta.gated.length === 1 ? '' : 's'} ${meta.gated.length === 1 ? 'is' : 'are'} gated: they run only after you approve the exact action.`);
  }
  if (meta.mcpServers.length > 0) sentences.push(`Connects to ${joinNames(meta.mcpServers)}.`);
  if (meta.subagents.length > 0) sentences.push(`Delegates to ${joinNames(meta.subagents)}.`);
  if (meta.channels.length > 0) sentences.push(`Reports to ${joinNames(meta.channels)}.`);
  if (meta.approval) sentences.push('Risky actions wait for human approval.');
  else if (meta.awaitHuman) sentences.push('Can pause to ask a human.');
  if (scheduleHuman) {
    const cadence = `${scheduleHuman.charAt(0).toLowerCase()}${scheduleHuman.slice(1)}`;
    sentences.push(scheduleEnabled === false ? `Its schedule is paused: ${cadence}.` : `Runs on a schedule: ${cadence}.`);
  }
  if (sentences.length === 0) return ['No tools beyond the model.'];
  sentences.push('Nothing else.');
  return sentences;
}

function Chips(props: { items: Array<{ key: string; label: ComponentChildren; title?: string | undefined }> }) {
  return (
    <ul class="agent-chips">
      {props.items.map((item) => <li key={item.key} class="agent-chip" title={item.title}>{item.label}</li>)}
    </ul>
  );
}

/** One labelled group of what the agent can reach; nothing when it is empty. */
function UseGroup(props: { label: string; children: ComponentChildren; when?: boolean }) {
  if (props.when === false) return null;
  return (
    <div class="agent-use-group">
      <h3 class="agent-use-label">{props.label}</h3>
      {props.children}
    </div>
  );
}

/** What stops this agent before it acts, as one plain sentence. */
export function approvalGateSentence(meta: AgentDetailMeta): string {
  const gated = meta.gated?.length ?? 0;
  if (meta.approval && gated > 0) return `Risky actions and ${gated} command pattern${gated === 1 ? '' : 's'} wait for your approval.`;
  if (meta.approval) return 'Risky actions wait for your approval.';
  if (gated > 0) return `${gated} command pattern${gated === 1 ? '' : 's'} run only after you approve the exact action.`;
  if (meta.awaitHuman) return 'None, but it can pause to ask you.';
  return 'None. It acts without asking.';
}

function formatMetadataValue(value: unknown): string {
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (value == null) return '—';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/**
 * What the agent can use, grouped the way an operator asks about it: which
 * skills, which tools, which servers, and what makes it stop and ask. The
 * plain-sentence summary (#156) leads, so the closing "Nothing else." stays
 * true; runtime facts and free-form metadata sit one fold away.
 */
function WhatItCanUse(props: { data: AgentDetailPayload }) {
  const { meta } = props.data;
  const skills = [
    ...meta.skills.explicit.map((skill) => ({ key: skill, label: skill })),
    ...(meta.skills.auto ? [{ key: 'auto', label: meta.skills.trusted ? 'auto · trusted' : 'auto-discover' }] : []),
  ];
  const tools = [
    ...(meta.filesystem && meta.filesystem.length > 0 ? [{ key: 'fs', label: `files: ${meta.filesystem.join(' · ')}` }] : []),
    ...(typeof meta.bashCommands === 'number' ? [{ key: 'bash', label: `bash: ${meta.bashCommands} cmd${meta.bashCommands === 1 ? '' : 's'}` }] : []),
    ...(meta.gated && meta.gated.length > 0 ? [{ key: 'gated', label: `gated: ${meta.gated.length}`, title: meta.gated.join(' · ') }] : []),
    ...(meta.awaitHuman ? [{ key: 'await', label: 'await_human' }] : []),
  ];
  const runtime = [
    { label: 'Model', value: props.data.model, mono: true },
    ...(typeof meta.timeout === 'number' ? [{ label: 'Timeout', value: `${meta.timeout}s`, mono: true }] : []),
    ...(typeof meta.maxSteps === 'number' ? [{ label: 'Max steps', value: String(meta.maxSteps), mono: true }] : []),
    ...(meta.version ? [{ label: 'Version', value: `v${meta.version}`, mono: true }] : []),
    ...Object.entries(props.data.metadata ?? {}).map(([key, value]) => ({ label: key, value: formatMetadataValue(value), mono: true })),
  ];
  const schedule = props.data.scheduleHuman ?? props.data.schedule;
  return (
    <Card title="What it can use" class="agent-use-card">
      <div class="ui-card-body agent-use-body">
        <p class="agent-use-summary">{capabilitySentences(meta, schedule, props.data.scheduleEnabled).join(' ')}</p>
        <UseGroup label="Skills"><Chips items={skills.length > 0 ? skills : [{ key: 'none', label: 'none' }]} /></UseGroup>
        <UseGroup label="Tools" when={tools.length > 0}><Chips items={tools} /></UseGroup>
        <UseGroup label="MCP" when={meta.mcpServers.length > 0}><Chips items={meta.mcpServers.map((name) => ({ key: name, label: name }))} /></UseGroup>
        <UseGroup label="Delegates to" when={meta.subagents.length > 0}><Chips items={meta.subagents.map((name) => ({ key: name, label: name }))} /></UseGroup>
        <UseGroup label="Reports to" when={meta.channels.length > 0}><Chips items={meta.channels.map((name) => ({ key: name, label: name }))} /></UseGroup>
        <UseGroup label="Approval gate"><p class="agent-use-text">{approvalGateSentence(meta)}</p></UseGroup>
        <details class="agent-use-more">
          <summary>Runtime details</summary>
          <FactList items={runtime} />
        </details>
      </div>
    </Card>
  );
}

/** Compact a final response into the outcome-first sentence used while skimming jobs. */
export function recentJobSummary(value: string, max = 280): string {
  const compact = value
    .replace(/```[\s\S]*?```/g, ' Code output available in the full response. ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/\[([^\]]+)]\([^)]+\)/g, '$1')
    .replace(/[*_~`>|]/g, '')
    .replace(/\s+/g, ' ')
    // The status already states the outcome; a leading "✅ Complete:" only pushes
    // the part worth reading off the first line.
    // Agents often stack the prefix ("✅ Complete: ✅ Complete: …"), so strip it
    // until nothing is left to strip.
    .replace(/^(?:[✅❌⚠️❗🚧🔴\s]*(?:incomplete|complete|completed|done|success|succeeded|failed|failure|error)\s*[:—-])+\s*/iu, '')
    .replace(/^[✅❌⚠️❗🚧🔴\s]+/u, '')
    .trim();
  if (compact.length <= max) return compact;
  return `${compact.slice(0, max).trimEnd()}…`;
}

/** Split a job summary into its one-line outcome and the supporting detail. */
export function splitJobSummary(value: string): { headline: string; detail: string } {
  const match = /^(.{20,140}?[.!?;])\s+(?=[A-Z(“"])/.exec(value);
  if (!match) return { headline: value, detail: '' };
  return { headline: match[1], detail: value.slice(match[0].length).trim() };
}

function recentJobFallback(row: SessionRow): string {
  if (row.errorMessage) return errorText(row.errorMessage);
  if (row.subagentActive) return 'Working in a delegated agent. Its response will appear here when it returns.';
  if (row.status === 'preparing') return 'Preparing project context. The agent will start when its safe workspace is ready.';
  if (isExecutingSessionStatus(row.status)) {
    return 'This job is running. Its response will appear here when available.';
  }
  if (row.status === 'suspended') return 'Waiting for approval or input before this job can continue.';
  return 'This job ended without a final response.';
}

/** A run's state as the pill names it: glyph, word and colour together. */
export function runStatus(row: SessionRow): { tone: Tone; label: string } {
  if (row.subagentActive) return { tone: 'running', label: 'In a subagent' };
  if (row.status === 'preparing') return { tone: 'running', label: 'Preparing' };
  if (isExecutingSessionStatus(row.status)) return { tone: 'running', label: 'Running' };
  if (row.status === 'suspended' || row.status === 'waiting') return { tone: 'waiting', label: 'Needs you' };
  const outcome = sessionOutcome(row.status, row.errorCode, row.errorCause);
  if (outcome === 'completed') return { tone: 'done', label: row.outcome === 'idle' ? 'Nothing to do' : 'Done' };
  if (outcome === 'stopped') return { tone: 'neutral', label: 'Stopped' };
  if (outcome === 'incomplete') return { tone: 'waiting', label: 'Incomplete' };
  if (outcome === 'timeout') return { tone: 'failed', label: 'Timed out' };
  if (outcome === 'error') return { tone: 'failed', label: displayStatusLabel(row.status, row.errorCode, row.errorCause) === 'subagent ended' ? 'Subagent ended' : 'Failed' };
  return { tone: 'neutral', label: row.status };
}

/**
 * The finished runs that failed back to back, newest first. Runs still going
 * or waiting on someone are skipped, since they have not said yet; the first
 * finished run that did not fail ends the streak.
 */
export function failingStreak(rows: readonly SessionRow[]): SessionRow[] {
  const streak: SessionRow[] = [];
  for (const row of rows) {
    if (!isEndedStatus(row.status)) continue;
    if (runStatus(row).tone !== 'failed') break;
    streak.push(row);
  }
  return streak;
}

/** The agent's state for the head pill, from its newest runs. */
export function agentHealth(rows: readonly SessionRow[], schedulePaused: boolean): { tone: Tone; label: string } | null {
  if (rows.some((row) => runStatus(row).tone === 'running' && !isEndedStatus(row.status))) return { tone: 'running', label: 'Running' };
  if (rows.some((row) => row.status === 'suspended' && !row.subagentActive)) return { tone: 'waiting', label: 'Needs you' };
  if (failingStreak(rows).length > 0) return { tone: 'failed', label: 'Failing' };
  if (schedulePaused) return { tone: 'neutral', label: 'Paused' };
  const latest = rows.find((row) => isEndedStatus(row.status));
  if (!latest) return null;
  const last = runStatus(latest);
  return last.tone === 'done' ? { tone: 'ok', label: 'Healthy' } : { tone: last.tone, label: last.label };
}

function runWhen(at: number): string {
  return new Date(at).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

function runDuration(row: SessionRow): string | null {
  const ms = activeDuration(row.timing);
  return ms === null ? null : formatElapsedClock(ms);
}

export function RecentJobRow(props: { row: SessionRow }) {
  const { row } = props;
  const href = `/sessions/${encodeURIComponent(row.sessionId)}?project=${encodeURIComponent(row.project)}`;
  const summary = row.finalResponse?.trim() ? recentJobSummary(row.finalResponse) : recentJobFallback(row);
  const { headline, detail } = splitJobSummary(summary);
  const live = isExecutingSessionStatus(row.status) || row.subagentActive === true;
  const status = runStatus(row);
  const unseen = isUnseenResultsRow(row);
  const duration = runDuration(row);
  return (
    <article class={`job-row${live ? ' live' : ''}${unseen ? ' unseen' : ''}`} title={row.sessionId}>
      <div class="job-row-when">
        {/* The whole row is the link to the run, so what you read is what you click. */}
        <a class="job-row-link" href={href} aria-label={`Open job: ${headline}`}>
          <span title={formatApprovalTime(row.createdAt)}>{runWhen(row.createdAt)}</span>
        </a>
        <span class="job-row-trigger">{row.trigger}</span>
      </div>
      <StatusPill tone={status.tone}>{status.label}</StatusPill>
      <div class="job-row-outcome">
        <p class={`job-row-headline tone-${status.tone}`} title={detail ? `${headline} ${detail}` : headline}>{headline}</p>
        {(row.results?.length || row.finalResponse?.trim()) ? (
          <div class="job-row-extra">
            {row.results && row.results.length > 0 && <ResultChips results={row.results} unseen={unseen} />}
            {row.finalResponse?.trim() && (
              <details class="job-response">
                <summary>Full response</summary>
                <div class="job-response-content"><LogContent value={row.finalResponse} forceMarkdown /></div>
              </details>
            )}
          </div>
        ) : null}
      </div>
      <span class="job-row-duration">{duration ?? ''}</span>
    </article>
  );
}

/** Runs in the window for this project's agent. The list is one page, so a
 *  longer history takes the server's count when every row is this project's. */
export function jobCount(payload: SessionsPayload, project: string): number {
  const own = payload.sessions.filter((row) => row.project === project);
  return payload.nextCursor && own.length === payload.sessions.length ? payload.counts.all : own.length;
}

export function revisionContextSession(rows: SessionRow[], project: string): SessionRow | null {
  return rows.find((row) => row.project === project && (isEndedStatus(row.status) || row.status === 'suspended')) ?? null;
}

function RecentJobs(props: {
  agentId: string;
  project: string;
  /** The agent's runs, already loaded for the page head. */
  runs: FetchState<SessionsPayload>;
  /** From a Home results tile: only runs that recorded this metric. */
  metric?: string | undefined;
}) {
  const filtered = useFetch(
    `agent-jobs:${props.project}:${props.agentId}:${props.metric ?? ''}`,
    () => fetchSessions({ agent: props.agentId, project: props.project, window: '30d', detail: 'feed', metric: props.metric }),
    { refreshMs: 15_000, enabled: Boolean(props.metric) }
  );
  const { data, error, loading } = props.metric ? filtered : props.runs;
  const projectRows = (data?.sessions ?? []).filter((r) => r.project === props.project);
  const rows = projectRows.slice(0, 8);
  const seeAll = `/sessions?agent=${encodeURIComponent(props.agentId)}&project=${encodeURIComponent(props.project)}${props.metric ? `&metric=${encodeURIComponent(props.metric)}` : ''}`;
  const unseenCount = projectRows.filter(isUnseenResultsRow).length;

  return (
    <Card
      title={props.metric ? <>Runs that recorded {humanizeMetric(props.metric)}</> : 'Recent jobs'}
      count={data ? jobCount(data, props.project) : undefined}
      class="agent-jobs-card"
      meta={
        <>
          {unseenCount > 0 && <span class="agent-jobs-unseen">{unseenCount} with results not opened yet</span>}
          <span class="agent-jobs-window">last 30 days</span>
          {props.metric && <a class="ui-link" href={window.location.pathname}>all jobs</a>}
          <a class="ui-link" href={seeAll}>view all <span aria-hidden="true">→</span></a>
        </>
      }
    >
      {loading && !data && <Loading label="Loading jobs…" rows={5} />}
      {error && <div class="empty err">Failed to load jobs: {error.message}</div>}
      {data && rows.length === 0 && (
        <div class="empty">
          {props.metric
            ? <>
                No top-level runs of this agent recorded {humanizeMetric(props.metric)} in the last 30 days.
                When it works as a subagent, its results roll up to the run that delegated it.{' '}
                <a href={`/sessions?metric=${encodeURIComponent(props.metric)}`}>See every run that recorded it →</a>
              </>
            : 'No jobs in the last 30 days.'}
        </div>
      )}
      {rows.length > 0 && <div class="job-list">{rows.map((r) => <RecentJobRow key={r.sessionId} row={r} />)}</div>}
    </Card>
  );
}

/** The failing streak, what broke, and the two ways out: fix it, or try again. */
function FailingBanner(props: {
  streak: SessionRow[];
  autoPausedReason?: string | undefined;
  canFix: boolean;
  onFix: () => void;
  onRetry: () => void;
  retrying: boolean;
}) {
  const latest = props.streak[0]!;
  const oldest = props.streak[props.streak.length - 1]!;
  const reason = errorText(latest.errorMessage) || props.autoPausedReason || 'It stopped without saying why.';
  const title = props.streak.length > 1 ? `Failing ${props.streak.length} runs in a row` : 'The last run failed';
  const since = props.streak.length > 1 ? `Every run since ${runWhen(oldest.createdAt)} failed. ` : '';
  return (
    <section class="agent-failing" role="status" aria-label={title}>
      <span class="agent-failing-icon" aria-hidden="true">×</span>
      <div class="agent-failing-body">
        <h2 class="agent-failing-title">{title}</h2>
        <p class="agent-failing-text">{since}{reason}</p>
        {props.autoPausedReason && <p class="agent-failing-note">Its schedule paused itself after failing twice.</p>}
        <div class="agent-failing-actions">
          {props.canFix && (
            <button type="button" class="ui-btn is-spot" title="The reviser reads the failed run and proposes a fix. Nothing changes until you apply it." onClick={props.onFix}>
              <Wrench aria-hidden="true" strokeWidth={1.8} />Fix
            </button>
          )}
          <BusyButton
            class="ui-btn"
            busy={props.retrying}
            label={<><RotateCw aria-hidden="true" strokeWidth={1.8} />Retry run</>}
            busyLabel="Starting…"
            onClick={props.onRetry}
          />
          <a class="ui-link agent-failing-open" href={`/sessions/${encodeURIComponent(latest.sessionId)}?project=${encodeURIComponent(latest.project)}`}>Open the failed run <span aria-hidden="true">→</span></a>
        </div>
      </div>
    </section>
  );
}

function SourcePanel(props: { source: string; runPath: string }) {
  const [rendered, setRendered] = useState(true);
  const { frontmatter, body } = splitFrontmatter(props.source);
  return (
    <Card
      title="Source"
      class="agent-source-card"
      meta={
        <>
          <code class="agent-source-path">{props.runPath}</code>
          <button type="button" class="ui-btn is-small" onClick={() => setRendered((v) => !v)}>{rendered ? 'Raw' : 'Rendered'}</button>
          <CopyButton text={props.source} label="the agent source" variant="button">Copy</CopyButton>
        </>
      }
    >
      <div class="source-panel">
        {rendered ? (
          <div class="source-rendered">
            {frontmatter !== null && <FrontmatterView yaml={frontmatter} />}
            <div class="source-body"><LogContent value={body} forceMarkdown /></div>
          </div>
        ) : (
          <pre class="source-pre"><code>{props.source}</code></pre>
        )}
      </div>
    </Card>
  );
}

/** This agent's own Results tiles, counting only records it wrote. Each tile
 *  leads to the metrics store narrowed to this agent's records of that metric. */
function AgentResults(props: { project: string; agentId: string }) {
  const { data, error, loading } = useFetch(
    `agent-metrics:${props.project}:${props.agentId}`,
    () => fetchStoreRows('metrics', props.project),
    { refreshMs: 60_000 }
  );
  const source = useMemo(() => ({ projectId: props.project, agentId: props.agentId }), [props.project, props.agentId]);
  if (loading && !data) return <Loading label="Loading results…" />;
  if (error) return <div class="empty err">Failed to load results: {error.message}</div>;
  return (
    <MetricResults
      payload={data}
      source={source}
      hrefFor={(agg) => `/stores/metrics?project=${encodeURIComponent(props.project)}&agent=${encodeURIComponent(props.agentId)}&q=${encodeURIComponent(agg.metric)}`}
      emptyLabel="This agent has not recorded any results in the last 30 days."
    />
  );
}


function formatNextRun(iso: string): string {
  return new Date(iso).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

function tabLabel(label: string, count?: number | undefined): ComponentChildren {
  return (
    <>
      <span class="page-tab-label">{label}</span>
      {count !== undefined && count > 0 && <span class="page-tab-count">{count}</span>}
    </>
  );
}

export default function AgentDetail() {
  const { params } = useRoute();
  const project = decodeURIComponent(params.project ?? '');
  const runPath = (params.agent ?? '').split('/').map(decodeURIComponent).join('/');
  const entryState = agentDetailViewState(typeof window === 'undefined' ? '' : window.location.search);
  const [tab, setTab] = useState<AgentDetailTab>(entryState.tab);
  const [tutorialStep, setTutorialStep] = useState(entryState.tutorialStep);
  const [runOpen, setRunOpen] = useState(false);
  // Bumped by the "Revise agent" menu item; the launcher opens the reviser.
  const [reviseRequest, setReviseRequest] = useState(0);
  const [scheduleBusy, setScheduleBusy] = useState(false);
  // The switch flips on the click; the daemon's answer, or its refusal, wins.
  const [pendingScheduleOn, setPendingScheduleOn] = useState<boolean | null>(null);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [learningsCount, setLearningsCount] = useState<number | undefined>(undefined);
  const runButtonRef = useRef<HTMLButtonElement>(null);
  const tutorialActionRef = useRef<HTMLButtonElement>(null);
  // Reported up out of the Learnings tab. The tab is mounted from the start, so
  // this arrives on load without anyone opening it — which is the point: an
  // agent whose learnings stopped being read must say so on the page you land
  // on, not on the one you would only visit if you already suspected it.
  const [strandedAt, setStrandedAt] = useState<string | null>(null);

  const { data, error, loading, refetch } = useFetch(
    `agent-detail:${project}:${runPath}`,
    () => fetchAgentDetail(project, runPath)
  );
  useEffect(() => { setPendingScheduleOn(null); }, [data?.scheduleEnabled]);
  const agentId = data ? agentIdFromPath(data.path) : '';
  const runs = useFetch(
    `agent-jobs:${project}:${agentId}:`,
    () => fetchSessions({ agent: agentId, window: '30d', detail: 'feed' }),
    { refreshMs: 15_000, enabled: Boolean(agentId) }
  );
  const schedules = useFetch('agent-schedules', fetchSchedules, { refreshMs: 60_000, enabled: Boolean(data?.schedule) });
  const revisionHistory = useFetch(`agent-revision-count:${project}:${runPath}`, () => fetchRevisionHistory(project, runPath));

  useTitle(pageTitle(data ? data.name : 'Agent'));
  const { run, busy, error: runError } = useRunAgent(runPath, project);
  const goBack = useSmartBack('/agents');

  useEffect(() => {
    if (data && data.source === undefined && tab === 'source') setTab('jobs');
  }, [data, tab]);

  const updateTutorialStep = (next: 'run' | 'schedule' | null) => {
    setTutorialStep(next);
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (next === 'run') url.searchParams.set('onboarding', 'first-agent');
    else if (next === 'schedule') url.searchParams.set('onboarding', 'first-agent-schedule');
    else url.searchParams.delete('onboarding');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  };

  const advanceTutorial = () => updateTutorialStep(data?.schedule ? 'schedule' : null);
  const finishTutorial = () => {
    updateTutorialStep(null);
    requestAnimationFrame(() => runButtonRef.current?.focus());
  };

  const toggleSchedule = async () => {
    if (!data?.schedule || scheduleBusy) return;
    const pause = (pendingScheduleOn ?? data.scheduleEnabled !== false);
    setScheduleBusy(true);
    setScheduleError(null);
    setPendingScheduleOn(!pause);
    try {
      await setAgentSchedulePaused(project, runPath, pause);
      refetch();
      schedules.refetch();
    } catch (error) {
      setPendingScheduleOn(null);
      setScheduleError((error as Error).message);
    } finally {
      setScheduleBusy(false);
    }
  };

  useEffect(() => {
    if (!tutorialStep) return;
    const initial = tutorialStep === 'run' ? runButtonRef.current : tutorialActionRef.current;
    initial?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finishTutorial();
        return;
      }
      if (event.key !== 'Tab') return;
      const first = tutorialStep === 'run' ? runButtonRef.current : tutorialActionRef.current;
      const last = tutorialActionRef.current;
      if (!first || !last) return;
      if (first === last) {
        event.preventDefault();
        first.focus();
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tutorialStep, data]);

  useEffect(() => {
    if (data && tutorialStep === 'schedule' && !data.schedule) finishTutorial();
  }, [data, tutorialStep]);

  const projectRows = useMemo(
    () => (runs.data?.sessions ?? []).filter((row) => row.project === data?.projectId),
    [runs.data, data?.projectId],
  );
  const streak = useMemo(() => failingStreak(projectRows), [projectRows]);
  const health = data ? agentHealth(projectRows, Boolean(data.schedule) && data.scheduleEnabled === false) : null;
  const scheduleEntry = data && schedules.data?.schedules.find((entry) => entry.projectId === data.projectId && (entry.agentPath === data.path || entry.agentPath === data.runPath));
  const autoPaused = data && schedules.data?.autoPaused?.find((entry) => entry.project === data.projectId && (entry.path === data.path || entry.path === data.runPath));
  const revisionCount = revisionHistory.data ? revisionHistory.data.changesets.length + revisionHistory.data.revisions.length : undefined;

  const runTutorialCopy = firstAgentRunTutorialCopy(Boolean(data?.schedule));
  // undefined until the job list has answered; null when there is no finished run.
  const revisionSession = runs.data || runs.error ? revisionContextSession(runs.data?.sessions ?? [], project) : undefined;
  const currentRevisionSession = data
    && revisionSession?.project === data.projectId
    && revisionSession.agent.id === agentIdFromPath(data.path)
    ? revisionSession
    : null;
  const revisionSessionKnown = revisionSession !== undefined;
  const canRevise = data?.source !== undefined && revisionSessionKnown;
  const [pageRef, pageWidth] = useElementWidth((typeof window === 'undefined' ? 1440 : window.innerWidth) - 88);
  const pageSize = pageWidth < 700 ? 'narrow' : pageWidth < 960 ? 'mid' : 'wide';

  if (!data) {
    return (
      <div class="page-agent">
        <PageHead class="is-detail" title="Agent" search={false} backHref="/agents" onBack={goBack} />
        <PageWell>
          {loading && <Card><Loading label="Loading agent…" /></Card>}
          {error && <Card><div class="empty err">Failed to load agent: {error.message}</div></Card>}
        </PageWell>
      </div>
    );
  }

  const fix = () => {
    const failed = streak[0];
    openRevisePanel({
      projectId: data.projectId,
      agentPath: data.runPath,
      agentName: data.name,
      originSessionId: failed?.sessionId,
      fix: true,
      reason: failed ? undefined : autoPaused?.reason,
    });
  };

  const runBars = projectRows.slice(0, 14).reverse().map((row) => runStatus(row).tone);
  const schedule = data.scheduleHuman ?? data.schedule;
  const scheduleOn = pendingScheduleOn ?? data.scheduleEnabled !== false;

  const aboutFacts = [
    { label: termTitle('project'), value: data.projectId, mono: true },
    { label: 'File', value: data.path, mono: true },
    ...(data.schedule ? [{
      label: 'Schedule',
      value: (
        <div class={`schedule-spotlight-anchor${tutorialStep === 'schedule' ? ' is-active' : ''}`}>
          <div class="agent-schedule-control" {...(tutorialStep === 'schedule' ? { 'aria-describedby': 'first-agent-schedule-tutorial-copy' } : {})}>
            <span class="agent-schedule-copy">{schedule}</span>
            <button
              type="button"
              class={`schedule-switch${scheduleOn ? ' is-on' : ''}`}
              role="switch"
              aria-checked={scheduleOn}
              aria-label={scheduleOn ? 'Schedule on' : 'Schedule paused'}
              disabled={scheduleBusy || tutorialStep === 'schedule'}
              onClick={() => void toggleSchedule()}
            >
              <span aria-hidden="true" />
              {scheduleOn ? 'On' : 'Paused'}
            </button>
          </div>
          {tutorialStep === 'schedule' && (
            <div class="first-agent-spotlight-card schedule-spotlight-card" role="dialog" aria-modal="true" aria-label="Enable your agent schedule when ready">
              <small>2 of 2</small>
              <strong>Turn on autopilot</strong>
              <span id="first-agent-schedule-tutorial-copy">When the results look right, enable the schedule. It stays paused until then.</span>
              <button ref={tutorialActionRef} type="button" onClick={finishTutorial}>Finish</button>
            </div>
          )}
        </div>
      ),
    }] : []),
    ...(scheduleOn && scheduleEntry?.nextRun ? [{ label: 'Next run', value: formatNextRun(scheduleEntry.nextRun) }] : []),
    ...(runBars.length > 0 ? [{ label: `Last ${runBars.length} run${runBars.length === 1 ? '' : 's'}`, value: <RunBars runs={runBars} /> }] : []),
  ];

  const revisionContext = currentRevisionSession
    ? {
      sessionId: currentRevisionSession.sessionId,
      projectId: data.projectId,
      agentName: data.name,
      agentFilePath: currentRevisionSession.agent.filePath ?? data.path,
      model: data.model,
      sessionStatus: currentRevisionSession.status,
      errorCode: currentRevisionSession.errorCode,
      errorMessage: currentRevisionSession.errorMessage,
    }
    : { sessionId: '', projectId: data.projectId, agentName: data.name, agentFilePath: data.path, model: data.model };

  return (
    <div class="page-agent" ref={pageRef} data-size={pageSize}>
      {tutorialStep && <div class="first-agent-spotlight-backdrop" aria-hidden="true" />}
      <PageHead
        class="is-detail agent-head"
        backHref="/agents" onBack={goBack}
        avatar={data.name}
        title={data.name}
        search={false}
        status={health && <StatusPill tone={health.tone}>{health.label}</StatusPill>}
        actions={
          <>
            <div class={`run-spotlight-anchor${tutorialStep === 'run' ? ' is-active' : ''}`}>
              <BusyButton
                buttonRef={runButtonRef}
                busy={busy}
                class="btn-cta agent-run-cta"
                ariaDisabled={tutorialStep === 'run'}
                {...(tutorialStep === 'run' ? { describedBy: 'first-agent-run-tutorial-copy' } : {})}
                label={<><Play aria-hidden="true" strokeWidth={1.8} /><span class="agent-run-label">Run agent</span></>}
                busyLabel="Starting…"
                onClick={() => { if (!tutorialStep) void run(); }}
              />
              {tutorialStep === 'run' && (
                <div class="first-agent-spotlight-card" role="dialog" aria-modal="true" aria-label="Run your first agent">
                  {runTutorialCopy.progress && <small>{runTutorialCopy.progress}</small>}
                  <strong>Test it manually</strong>
                  <span id="first-agent-run-tutorial-copy">Run once and review the result.</span>
                  <button ref={tutorialActionRef} type="button" onClick={data.schedule ? advanceTutorial : finishTutorial}>{runTutorialCopy.action}</button>
                </div>
              )}
            </div>
            <MenuPopover
              wrapClass="agent-menu"
              label="More actions for this agent"
              title="More actions"
              triggerClass={(open) => `page-icon-button agent-menu-trigger${open ? ' is-on' : ''}`}
            >
              {(close) => (
                <>
                  <button
                    type="button"
                    class="menu-item"
                    role="menuitem"
                    disabled={busy}
                    title="Start a run with a one-off instruction, a different model, or both"
                    onClick={() => { close(); setRunOpen(true); }}
                  >Run with custom…</button>
                  {canRevise && (
                    <button
                      type="button"
                      class="menu-item"
                      role="menuitem"
                      title={currentRevisionSession ? 'Revise this agent using its latest completed job as context' : 'Revise this agent from its current source'}
                      onClick={() => { close(); setReviseRequest((count) => count + 1); }}
                    >Revise agent</button>
                  )}
                  <a class="menu-item" role="menuitem" href={`/sessions?agent=${encodeURIComponent(agentIdFromPath(data.path))}&project=${encodeURIComponent(project)}`} onClick={() => close()}>All runs of this agent</a>
                </>
              )}
            </MenuPopover>
          </>
        }
      />

      <Tabs
        label="Agent views"
        value={tab}
        onChange={setTab}
        listWrapClass="page-tabs agent-tabs"
        tabs={[
          {
            id: 'jobs' as AgentDetailTab,
            label: tabLabel('Recent jobs', runs.data ? jobCount(runs.data, data.projectId) : undefined),
            panelClass: 'tab-panel',
            panel: <RecentJobs agentId={agentIdFromPath(data.path)} project={data.projectId} metric={entryState.metric} runs={runs} />,
          },
          {
            id: 'results' as AgentDetailTab,
            label: tabLabel('Results'),
            panelClass: 'tab-panel',
            panel: tab === 'results'
              ? <Card title="Results" class="agent-results-card"><div class="ui-card-body"><AgentResults project={data.projectId} agentId={agentIdFromPath(data.path)} /></div></Card>
              : null,
          },
          {
            id: 'learnings' as AgentDetailTab,
            label: tabLabel('Learnings', learningsCount),
            panelClass: 'tab-panel',
            panel: (
              <Card title="Learnings" count={learningsCount} meta="all sessions" class="agent-learnings-card">
                <div class="ui-card-body">
                  <AgentLearningsPanel project={data.projectId} runPath={data.runPath} hoistStranded={setStrandedAt} onCount={setLearningsCount} />
                </div>
              </Card>
            ),
          },
          {
            id: 'revisions' as AgentDetailTab,
            label: tabLabel('Revisions', revisionCount),
            panelClass: 'tab-panel',
            panel: tab === 'revisions'
              ? <Card title="Revisions" count={revisionCount} class="agent-revisions-card"><div class="ui-card-body"><AgentRevisionsPanel project={data.projectId} path={data.runPath} /></div></Card>
              : null,
          },
          ...(data.source !== undefined
            ? [{
              id: 'source' as AgentDetailTab,
              label: tabLabel('Source'),
              panelClass: 'tab-panel',
              panel: <SourcePanel source={data.source} runPath={data.runPath} />,
            }]
            : []),
        ]}
        renderPanels={(panels) => (
          <PageWell layout="aside" class="agent-well">
            <div class="well-stack agent-main">
              {(runError && !runOpen) || scheduleError ? <p class="agent-error" role="alert">{runError && !runOpen ? runError : scheduleError}</p> : null}
              {streak.length > 0 && (
                <FailingBanner
                  streak={streak}
                  autoPausedReason={autoPaused?.reason}
                  canFix={data.source !== undefined}
                  onFix={fix}
                  onRetry={() => void run()}
                  retrying={busy}
                />
              )}
              <StrandedLearningsBanner strandedAt={strandedAt} />
              {canRevise && (
                <div class="agent-revise-row">
                  {/* Both branches reach the same reviser. A finished run is the
                      best evidence, so it is used when there is one; a never-run
                      agent is revised from its current source instead. */}
                  <AgentRevisionLauncher
                    hideTrigger
                    openRequest={reviseRequest}
                    ended={currentRevisionSession ? isEndedStatus(currentRevisionSession.status) : true}
                    atGate={currentRevisionSession?.status === 'suspended'}
                    target={currentRevisionSession ? undefined : { kind: 'agent', project: data.projectId, path: data.runPath }}
                    context={revisionContext}
                  />
                </div>
              )}
              {panels}
            </div>
            <aside class="well-stack agent-aside" aria-label="About this agent">
              <Card title="About" class="agent-about-card">
                <div class="ui-card-body">
                  <p class={`agent-about-desc${data.description ? '' : ' is-empty'}`}>{data.description || 'No description.'}</p>
                  <FactList items={aboutFacts} />
                </div>
              </Card>
              <WhatItCanUse data={data} />
              {data.meta.mcpServers.length > 0 && <McpServersPanel project={data.projectId} runPath={data.runPath} />}
            </aside>
          </PageWell>
        )}
      />

      <RunCustomDialog
        open={runOpen}
        agentName={data.name}
        agentModel={data.model}
        busy={busy}
        error={runError}
        onSubmit={(custom) => { void run(custom); }}
        onClose={() => { if (!busy) setRunOpen(false); }}
      />
    </div>
  );
}
