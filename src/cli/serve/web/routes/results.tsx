import { useMemo, useState } from 'preact/hooks';
import { MessageSquareText } from 'lucide-preact';
import { fetchAgents, fetchInfo, fetchStoreRows } from '../lib/api';
import { useFetch } from '../hooks/use-fetch';
import { useIsPhone } from '../hooks/use-is-phone';
import { useTitle } from '../hooks/use-title';
import { Loading } from '../components/loading';
import { InlineError } from '../components/error-banner';
import { PageHead, PageWell } from '../components/page-chrome';
import {
  aggregateMetricRange,
  aggregateMetricsByAgent,
  bucketMetricSeries,
  headline,
  latestMetricNotes,
  METRIC_WINDOW_DAYS,
  metricChipLabel,
  MetricSpark,
  readMetricsWindow,
  writeMetricsWindow,
  type AgentMetricGroup,
  type MetricAgg,
} from '../components/metric-results';
import { agentDetailHref } from '../lib/links';
import { displayAgentName, formatApprovalTime, formatRelativeTime, plural } from '../lib/format';
import { pageTitle } from '../lib/brand';
import { term } from '../lib/terms';

const DAY_MS = 86_400_000;
const NOTE_ROWS = 3;
/** Numbers shown in grey after an agent's main one. */
const EXTRA_METRICS = 3;

function windowLabel(days: number): string {
  return days === 1 ? 'Today' : `${days} days`;
}

function windowPhrase(days: number): string {
  return days === 1 ? 'last 24 hours' : `last ${days} days`;
}

type Change = { text: string; tone: 'up' | 'down' | 'flat' };

/** The main number against the same span just before it. */
export function metricChange(now: number, before: number | undefined): Change {
  if (before === undefined || before === 0) return now > 0 ? { text: 'new', tone: 'up' } : { text: 'same', tone: 'flat' };
  const pct = Math.round(((now - before) / before) * 100);
  if (pct === 0) return { text: 'same', tone: 'flat' };
  return pct > 0 ? { text: `↑ ${pct}%`, tone: 'up' } : { text: `↓ ${Math.abs(pct)}%`, tone: 'down' };
}

function metricText(agg: MetricAgg): string {
  const { big, name } = metricChipLabel(agg);
  return `${big} ${name}`;
}

export default function Results() {
  useTitle(pageTitle('Results'));
  const info = useFetch('results-info', () => fetchInfo(), { refreshMs: 60_000 });
  const agents = useFetch('results-agents', () => fetchAgents(), { refreshMs: 60_000 });
  const metricRows = useFetch('results-metrics', () => fetchStoreRows('metrics'), { refreshMs: 60_000 });
  const [days, setDaysState] = useState(() => readMetricsWindow());
  const setDays = (next: number) => { writeMetricsWindow(next); setDaysState(next); };

  const isPhone = useIsPhone();
  const now = Date.now();
  const groups = useMemo(() => aggregateMetricsByAgent(metricRows.data, days), [metricRows.data, days]);
  const notes = useMemo(
    () => latestMetricNotes(metricRows.data, { from: Date.now() - days * DAY_MS }, NOTE_ROWS),
    [metricRows.data, days],
  );
  const byProject = useMemo(() => {
    const map = new Map<string, AgentMetricGroup[]>();
    for (const group of groups) {
      const list = map.get(group.source.projectId);
      if (list) list.push(group);
      else map.set(group.source.projectId, [group]);
    }
    return [...map.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  }, [groups]);

  const projectName = (id: string) => info.data?.projects.find((project) => project.id === id)?.about?.name ?? id;
  const findAgent = (projectId: string, agentId: string | undefined) => agents.data?.agents.find((candidate) =>
    candidate.projectId === projectId && candidate.path.replace(/\.agentuse$/, '') === agentId);
  const agentName = (projectId: string, agentId: string | undefined) => {
    const agent = findAgent(projectId, agentId);
    return agent ? displayAgentName(agent.name, agent.path, agentId ?? agent.path) : displayAgentName(undefined, agentId, agentId ?? '');
  };

  const error = metricRows.error ?? agents.error ?? info.error;
  const loading = metricRows.loading && metricRows.data === null;
  const subtitle = loading ? undefined : `${plural(groups.length, 'agent')} · ${windowPhrase(days)}`;

  const windowSwitch = (
    <div class="results-window" role="group" aria-label="Results window">
      {METRIC_WINDOW_DAYS.map((option) => (
        <button
          key={option}
          type="button"
          class={option === days ? 'on' : ''}
          aria-pressed={option === days}
          onClick={() => setDays(option)}
        >
          {windowLabel(option)}
        </button>
      ))}
    </div>
  );

  return (
    <div class="page-results">
      <PageHead
        title="Results"
        subtitle={subtitle}
        actions={isPhone ? undefined : windowSwitch}
      />
      <PageWell class="results-well">
        {isPhone && windowSwitch}
        {error && <InlineError>Failed to load results: {error.message}</InlineError>}
        {loading && <Loading label="Loading results…" rows={5} />}
        {!loading && !error && groups.length === 0 && (
          <div class="results-empty">
            <strong>No results in the {windowPhrase(days)}.</strong>
            <span>An agent shows up here when it records a number with the record_metric tool.</span>
          </div>
        )}
        {notes.length > 0 && (
          <section class="results-group">
            <h3 class="ui-section-label">
              <MessageSquareText aria-hidden="true" strokeWidth={1.7} />
              Latest notes
              <span class="results-count">{notes.length}</span>
            </h3>
            {notes.map((note) => {
              const body = (
                <>
                  <span class="results-name">{agentName(note.projectId, note.agentId)}</span>
                  <span class="results-note">{note.note}</span>
                  <span class="results-time" title={formatApprovalTime(note.at)}>{formatRelativeTime(note.at).replace(' ago', '')}</span>
                </>
              );
              const key = `${note.at}:${note.metric}:${note.agentId ?? ''}`;
              return note.sessionId
                ? <a class="results-row is-note" key={key} href={`/sessions/${encodeURIComponent(note.sessionId)}?project=${encodeURIComponent(note.projectId)}`}>{body}</a>
                : <div class="results-row is-note" key={key}>{body}</div>;
            })}
          </section>
        )}
        {byProject.map(([projectId, list]) => (
          <section class="results-group" key={projectId} id={`results-${projectId}`}>
            <h3 class="ui-section-label">
              {projectName(projectId)}
              <span class="results-count">{list.length}<span class="results-count-words"> {list.length === 1 ? 'agent' : 'agents'} recorded results</span></span>
              <a class="results-open" href={`/agents/${encodeURIComponent(projectId)}`}>Open {term('project')}</a>
            </h3>
            {list.map((group) => {
              const agent = findAgent(group.source.projectId, group.source.agentId);
              const lead = group.metrics[0]!;
              const leadLabel = metricChipLabel(lead);
              const useValue = lead.hasValue && !lead.mixedUnits;
              const before = aggregateMetricRange(metricRows.data, {
                from: now - 2 * days * DAY_MS,
                to: now - days * DAY_MS,
                projectId: group.source.projectId,
                agentId: group.source.agentId,
              }).find((agg) => agg.metric === lead.metric);
              const change = metricChange(headline(lead), before ? headline(before) : undefined);
              const rest = group.metrics.slice(1, 1 + EXTRA_METRICS).map(metricText).join(' · ');
              const href = agent
                ? agentDetailHref(agent.projectId, agent.runPath, { tab: 'results' })
                : `/sessions?agent=${encodeURIComponent(group.source.agentId)}&project=${encodeURIComponent(group.source.projectId)}`;
              return (
                <a class="results-row" key={`${group.source.projectId}/${group.source.agentId}`} href={href} title={lead.note}>
                  <span class="results-name">{agentName(group.source.projectId, group.source.agentId)}</span>
                  <span class="results-lead"><strong>{leadLabel.big}</strong><span>{leadLabel.name}</span></span>
                  <span class="results-rest">{rest}</span>
                  <MetricSpark series={bucketMetricSeries(lead.events, days, useValue, now)} kind="bars" />
                  <span class={`results-change tone-${change.tone}`} title={`Against the ${days === 1 ? '24 hours' : `${days} days`} before`}>{change.text}</span>
                  <span class="results-time" title={formatApprovalTime(group.latestAt)}>{formatRelativeTime(group.latestAt).replace(' ago', '')}</span>
                </a>
              );
            })}
          </section>
        ))}
      </PageWell>
    </div>
  );
}
