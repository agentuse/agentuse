import type { ComponentChildren, RefObject } from 'preact';
import { useLocation } from 'preact-iso';
import { useIsPhone } from '../hooks/use-is-phone';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { CalendarClock, Columns3, Folder, LayoutGrid, List, Network, Play, Search, Star, X } from 'lucide-preact';
import type { AboutInfo, AgentRow, SessionRow, SessionsPayload } from '../lib/api';
import { fetchAgents, fetchInfo, fetchSessions } from '../lib/api';
import { useSessionsStream } from '../hooks/use-sessions-stream';
import { term } from '../lib/terms';
import { matchesAgentFilter } from '../lib/agent-filter';
import { LogContent } from '../components/content';
import { useFetch } from '../hooks/use-fetch';
import { useTitle } from '../hooks/use-title';
import { useAgentsView, type AgentsView } from '../hooks/use-agents-view';
import { isRunningStatus } from '../lib/format';
import { pageTitle } from '../lib/brand';
import { useFollowing } from '../hooks/use-following';
import { useAgentColumns } from '../hooks/use-agent-columns';
import { useRunAgent } from '../hooks/use-run-agent';
import { useSmartBack } from '../hooks/use-smart-back';
import { Loading } from '../components/loading';
import { RunCustomDialog } from '../components/run-custom-dialog';
import { AgentGraphView } from '../components/agent-graph-view';
import { GroupRail } from '../components/group-rail';
import { SchedulePill } from '../components/schedule-pill';
import { LastRunStatus, RecentRunBars, runStatusTone } from '../components/run-health';
import { agentDetailHref } from '../lib/links';
import { NewAgentButton } from '../components/agent-create-dialog';
import { fetchSiteWorkflow } from '../lib/site-workflows';
import { InlineError } from '../components/error-banner';
import { MenuPopover } from '../components/menu-popover';
import { LinkRow, ListLabel, RowList, AgentAvatar, Card, PageHead, PageTabs, PageWell, StatusPill, type PageTab } from '../components/page-chrome';

/** Shared empty fallback, so a miss never hands a memoizing child a fresh array. */
const NO_AGENTS: AgentRow[] = [];

/**
 * How much room the page has. Measured on the page itself, not the window:
 * the Mac app's side pane and the browser's reviser pane both narrow the page
 * while the window stays wide.
 */
type PageSize = 'wide' | 'mid' | 'narrow';

function sizeFor(width: number): PageSize {
  if (width >= 1040) return 'wide';
  return width >= 680 ? 'mid' : 'narrow';
}

function usePageSize(): [RefObject<HTMLDivElement>, PageSize] {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<PageSize>('wide');
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    setSize(sizeFor(el.getBoundingClientRect().width));
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setSize(sizeFor(entry.contentRect.width));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

/**
 * Starts the agent in the background and navigates straight to its live session
 * view. The run endpoint pre-assigns the session id and returns it before the
 * run produces anything, so the redirect can carry it (plus a view token on
 * token-gated daemons) and the session page streams the run as it happens.
 */
function RunButton(props: { agent: AgentRow }) {
  const { run, busy, error } = useRunAgent(props.agent.runPath, props.agent.projectId);

  const onRun = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    void run();
  };

  return (
    <button
      type="button"
      class="ui-btn is-small agents-run"
      disabled={busy}
      onClick={onRun}
      aria-label={`Run ${props.agent.name} now`}
      title={error ?? 'Run this agent now and open its session'}
    >
      {busy ? <span class="btn-spinner" aria-hidden="true" /> : <Play aria-hidden="true" strokeWidth={1.8} />}
      <span class="agents-run-label">Run now</span>
    </button>
  );
}

function FollowStar(props: { filled?: boolean; class?: string }) {
  return <Star class={props.class ?? 'agents-star'} aria-hidden="true" strokeWidth={1.8} fill={props.filled ? 'currentColor' : 'none'} />;
}

/**
 * Per-agent overflow menu. Holds what the row leaves out (description, model,
 * schedule expression, metadata) plus Run with custom, Open, and Follow.
 */
function AgentMenu(props: { agent: AgentRow; pinned: boolean; onTogglePin: () => void }) {
  const { agent, pinned, onTogglePin } = props;
  const [runOpen, setRunOpen] = useState(false);
  const { run, busy, error } = useRunAgent(agent.runPath, agent.projectId);

  return (
    <>
      <MenuPopover
        wrapClass="agent-menu"
        label={`More for ${agent.name}`}
        triggerClass={(open) => (open ? 'agents-menu-btn is-open' : 'agents-menu-btn')}
      >
        {(close) => (
          <>
          <div class="menu-name">{agent.name}</div>
          {agent.description && <div class="menu-desc">{agent.description}</div>}
          <div class="menu-meta">
            <span class="menu-meta-label">Model</span>
            <span class="menu-meta-value">{agent.model}</span>
          </div>
          {agent.schedule && (
            <div class="menu-meta">
              <span class="menu-meta-label">Schedule</span>
              <SchedulePill class="menu-meta-value" schedule={agent.schedule} human={agent.scheduleHuman} enabled={agent.scheduleEnabled} />
            </div>
          )}
          {agent.metadata && Object.keys(agent.metadata).length > 0 && (
            <div class="menu-meta-block">
              <span class="menu-meta-label">Metadata</span>
              <div class="menu-kv">
                {Object.entries(agent.metadata).map(([k, v]) => (
                  <div class="menu-kv-row" key={k}>
                    <span class="menu-kv-key">{k}</span>
                    <span class="menu-kv-val"><MetaValue value={v} /></span>
                  </div>
                ))}
              </div>
            </div>
          )}
          <div class="menu-sep" />
          <button
            type="button"
            class="menu-item"
            role="menuitem"
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); close(); setRunOpen(true); }}
          >
            <Play class="menu-icon" aria-hidden="true" strokeWidth={1.8} />
            <span>Run with custom…</span>
          </button>
          <a
            class="menu-item"
            role="menuitem"
            href={agentDetailHref(agent.projectId, agent.runPath)}
            onClick={() => close()}
          >
            <svg class="menu-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M6 4 2.5 8 6 12" /><path d="M10 4l3.5 4L10 12" />
            </svg>
            <span>Open agent</span>
          </a>
          <button
            type="button"
            class={pinned ? 'menu-item unpin' : 'menu-item'}
            role="menuitem"
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); onTogglePin(); close(); }}
          >
            <FollowStar filled={pinned} class="menu-icon" />
            <span>{pinned ? 'Unfollow' : 'Follow'}</span>
          </button>
          </>
        )}
      </MenuPopover>
      <RunCustomDialog
        open={runOpen}
        agentName={agent.name}
        agentModel={agent.model}
        busy={busy}
        error={error}
        onSubmit={(custom) => { void run(custom); }}
        onClose={() => { if (!busy) setRunOpen(false); }}
      />
    </>
  );
}

function projectAnchor(projectId: string): string {
  return `project-${projectId.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
}

/** Link to the focused single-project agents view (/agents/:project). */
export function agentsProjectHref(projectId: string): string {
  return `/agents/${encodeURIComponent(projectId)}`;
}

/**
 * Recent sessions per agent file (newest first), joined client-side: sessions
 * carry an absolute `agent.filePath` while agents carry a project-relative
 * `path`, so each session is assigned to the agent whose path is the LONGEST
 * suffix of that file path within the same project — a root-level
 * `deploy.agentuse` must not claim runs of a nested `staging/deploy.agentuse`.
 */
function runHistoryFinder(agents: AgentRow[], sessions: SessionRow[]): (agent: AgentRow) => SessionRow[] {
  const agentsByProject = new Map<string, AgentRow[]>();
  for (const a of agents) {
    const list = agentsByProject.get(a.projectId);
    if (list) list.push(a);
    else agentsByProject.set(a.projectId, [a]);
  }
  const runs = new Map<string, SessionRow[]>();
  for (const s of sessions) {
    const filePath = s.agent.filePath;
    if (!filePath) continue;
    let owner: AgentRow | undefined;
    for (const a of agentsByProject.get(s.project) ?? []) {
      if (!filePath.endsWith(`/${a.path}`)) continue;
      if (!owner || a.path.length > owner.path.length) owner = a;
    }
    if (!owner) continue;
    const key = `${owner.projectId}::${owner.path}`;
    const list = runs.get(key);
    if (list) list.push(s);
    else runs.set(key, [s]);
  }
  for (const list of runs.values()) list.sort((a, b) => b.createdAt - a.createdAt);
  const empty: SessionRow[] = [];
  return (agent) => runs.get(`${agent.projectId}::${agent.path}`) ?? empty;
}

interface PinApi {
  isPinned: (a: AgentRow) => boolean;
  toggle: (a: AgentRow) => void;
}

/** Everything a rendered agent row or card needs beyond the agent itself. */
interface RowCtx {
  pins: PinApi;
  columns: string[];
  runsFor: (a: AgentRow) => SessionRow[];
  lastRunFor: (a: AgentRow) => SessionRow | undefined;
}

function stripExtension(path: string): string {
  return path.replace(/\.agentuse$/, '');
}

interface DirectoryGroup {
  directory: string;
  agents: AgentRow[];
  about: AboutInfo | undefined;
  label: string;
}

/** The full parent directory is the useful grouping boundary, not just its first segment. */
function agentDirectory(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

/**
 * A project's agents split by their real parent directories. A folder's
 * ABOUT.md names its group (#156) and the raw path stays visible beside it.
 * The root group leads; the rest order by their shown label (numeric-aware),
 * so ABOUT names like "1 · Intake" set the walk order.
 */
function directoryGroups(agents: AgentRow[], aboutFor: (dir: string) => AboutInfo | undefined): DirectoryGroup[] {
  const groups = new Map<string, AgentRow[]>();
  for (const agent of agents) {
    const directory = agentDirectory(agent.path);
    const group = groups.get(directory);
    if (group) group.push(agent);
    else groups.set(directory, [agent]);
  }
  return [...groups.entries()]
    .map(([directory, grouped]) => {
      const about = directory ? aboutFor(directory) : undefined;
      return { directory, agents: grouped, about, label: about?.name ?? (directory || `${term('project')} root`) };
    })
    .sort((a, b) => {
      if (a.directory === '') return -1;
      if (b.directory === '') return 1;
      return a.label.localeCompare(b.label, undefined, { numeric: true });
    });
}

/** One header per folder, unless the whole project sits in its root. */
function showsFolders(groups: DirectoryGroup[]): boolean {
  return groups.length > 1 || (groups[0] !== undefined && groups[0].directory !== '');
}

function byName(a: AgentRow, b: AgentRow): number {
  return a.name.localeCompare(b.name, undefined, { numeric: true });
}

/** Gallery order: pinned first, then live runs, then most recently run, then name. */
function cardOrder(ctx: RowCtx): (a: AgentRow, b: AgentRow) => number {
  return (a, b) => {
    const pa = ctx.pins.isPinned(a) ? 1 : 0;
    const pb = ctx.pins.isPinned(b) ? 1 : 0;
    if (pa !== pb) return pb - pa;
    const ra = ctx.lastRunFor(a);
    const rb = ctx.lastRunFor(b);
    const la = isRunningStatus(ra?.status) ? 1 : 0;
    const lb = isRunningStatus(rb?.status) ? 1 : 0;
    if (la !== lb) return lb - la;
    const ta = ra?.createdAt ?? 0;
    const tb = rb?.createdAt ?? 0;
    if (ta !== tb) return tb - ta;
    return byName(a, b);
  };
}

function FolderHeader(props: { group: DirectoryGroup }) {
  const { group } = props;
  return (
    <div class="agents-folder" title={group.about?.description}>
      <Folder class="agents-folder-icon" aria-hidden="true" strokeWidth={1.7} />
      <span class="agents-folder-label">{group.label}</span>
      {group.about?.name && group.directory && <span class="agents-folder-path">{group.directory}/</span>}
      <span class="agents-folder-count">{group.agents.length}</span>
    </div>
  );
}

/**
 * One agent as a compact list row: initials, name over its path, then the
 * columns the reader picked (schedule, last run, Run now, metadata), then ⋯.
 */
function AgentListRow(props: { agent: AgentRow; ctx: RowCtx; showProject?: boolean | undefined }) {
  const a = props.agent;
  const pinned = props.ctx.pins.isPinned(a);
  return (
    <div class="agents-row">
      <a class="agents-row-id" href={agentDetailHref(a.projectId, a.runPath)} title={a.description}>
        <AgentAvatar name={a.name} size="sm" />
        <span class="agents-row-text">
          <span class="agents-row-name">
            <span class="agents-row-name-text">{a.name}</span>
            {pinned && !props.showProject && <span class="agents-row-followed" title="Following" aria-label="Following"><FollowStar filled /></span>}
          </span>
          <span class="agents-row-path">{props.showProject ? `${a.projectId} / ${stripExtension(a.path)}` : stripExtension(a.path)}</span>
        </span>
      </a>
      {props.ctx.columns.map((id) => <div class={`agents-cell ${columnCellClass(id)}`} key={id}><ColumnCell id={id} agent={a} ctx={props.ctx} /></div>)}
      <div class="agents-cell is-menu"><AgentMenu agent={a} pinned={pinned} onTogglePin={() => props.ctx.pins.toggle(a)} /></div>
    </div>
  );
}

function AgentList(props: { agents: AgentRow[]; ctx: RowCtx; template: string; groups?: DirectoryGroup[] | undefined; showProject?: boolean | undefined }) {
  const style = { '--agents-cols': props.template };
  if (!props.groups || !showsFolders(props.groups)) {
    return (
      <div class="agents-list" style={style}>
        {props.agents.map((a) => <AgentListRow key={`${a.projectId}::${a.path}`} agent={a} ctx={props.ctx} showProject={props.showProject} />)}
      </div>
    );
  }
  return (
    <div class="agents-list" style={style}>
      {props.groups.map((group) => (
        <div class="agents-folder-group" key={group.directory || '__root'}>
          <FolderHeader group={group} />
          {[...group.agents].sort(byName).map((a) => <AgentListRow key={`${a.projectId}::${a.path}`} agent={a} ctx={props.ctx} />)}
        </div>
      ))}
    </div>
  );
}

/** The schedule in words, or how a manual agent starts. */
function ScheduleText(props: { agent: AgentRow; manual: string }) {
  const a = props.agent;
  if (!a.schedule) return <span class="agents-schedule is-manual">{props.manual}</span>;
  return <SchedulePill class="agents-schedule" schedule={a.schedule} human={a.scheduleHuman} enabled={a.scheduleEnabled} showHuman />;
}

/**
 * One agent as a gallery card (the mockup's look): initials, name and where it
 * lives, what it does, its schedule beside its recent runs, then the last
 * run's state and Run now.
 */
function AgentCard(props: { agent: AgentRow; ctx: RowCtx; showProject?: boolean | undefined }) {
  const a = props.agent;
  const runs = props.ctx.runsFor(a);
  const pinned = props.ctx.pins.isPinned(a);
  return (
    <article class={isRunningStatus(runs[0]?.status) ? 'agents-card is-running' : 'agents-card'}>
      <div class="agents-card-head">
        <AgentAvatar name={a.name} size="lg" />
        <div class="agents-card-title">
          <a class="agents-card-name" href={agentDetailHref(a.projectId, a.runPath)}>{a.name}</a>
          {props.showProject
            ? <a class="agents-card-sub" href={agentsProjectHref(a.projectId)}>{a.projectId}</a>
            : <span class="agents-card-sub">{stripExtension(a.path)}</span>}
        </div>
        {pinned && !props.showProject && <span class="agents-row-followed" title="Following" aria-label="Following"><FollowStar filled /></span>}
        <AgentMenu agent={a} pinned={pinned} onTogglePin={() => props.ctx.pins.toggle(a)} />
      </div>
      <p class="agents-card-desc">{a.description || <span class="agents-faint">No description yet.</span>}</p>
      <div class="agents-card-when">
        <CalendarClock class="agents-card-when-icon" aria-hidden="true" strokeWidth={1.6} />
        <ScheduleText agent={a} manual="When you run it" />
        <RecentRunBars runs={runs} limit={14} />
      </div>
      <div class="agents-card-foot">
        <LastRunStatus session={runs[0]} />
        <RunButton agent={a} />
      </div>
    </article>
  );
}

function CardGrid(props: { agents: AgentRow[]; ctx: RowCtx; showProject?: boolean | undefined }) {
  return (
    <div class="agents-cards">
      {props.agents.map((a) => <AgentCard key={`${a.projectId}::${a.path}`} agent={a} ctx={props.ctx} showProject={props.showProject} />)}
    </div>
  );
}

/** A project's cards, in collapsible folder shelves when it has folders. */
function AgentShelves(props: { groups: DirectoryGroup[]; ctx: RowCtx; projectId: string }) {
  const order = cardOrder(props.ctx);
  if (!showsFolders(props.groups)) {
    return <CardGrid agents={[...(props.groups[0]?.agents ?? [])].sort(order)} ctx={props.ctx} />;
  }
  return (
    <div class="agents-shelves">
      {props.groups.map((group) => {
        const id = `${projectAnchor(props.projectId)}-directory-${(group.directory || 'root').replace(/[^a-zA-Z0-9_-]/g, '-')}`;
        return (
          <details class="agents-shelf" open key={group.directory || '__root'}>
            <summary aria-labelledby={id}>
              <Folder class="agents-folder-icon" aria-hidden="true" strokeWidth={1.7} />
              <h3 id={id} class="agents-folder-label">{group.label}</h3>
              {group.about?.name && group.directory && <span class="agents-folder-path">{group.directory}/</span>}
              {group.about?.description && <span class="agents-shelf-desc">{group.about.description}</span>}
              <span class="agents-folder-count">{group.agents.length}</span>
              <span class="agents-shelf-rule" aria-hidden="true" />
              <svg class="agents-shelf-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="m5 6 3 3 3-3" />
              </svg>
            </summary>
            <CardGrid agents={[...group.agents].sort(order)} ctx={props.ctx} />
          </details>
        );
      })}
    </div>
  );
}

/** Union of metadata keys across the loaded agents, sorted, for the column picker. */
function metadataKeys(agents: AgentRow[]): string[] {
  const keys = new Set<string>();
  for (const a of agents) {
    if (a.metadata) for (const k of Object.keys(a.metadata)) keys.add(k);
  }
  return [...keys].sort();
}

/**
 * One metadata value rendered for a cell: booleans as a flag, scalars as
 * truncated text, missing or non-scalar values as a faint dash. The framework
 * never interprets the key, so this only formats the value.
 */
function MetaValue({ value }: { value: unknown }) {
  if (value === true) return <span class="agents-meta-flag">true</span>;
  if (value === false) return <span class="agents-faint">false</span>;
  if (value == null) return <span class="agents-faint">—</span>;
  if (typeof value === 'string' || typeof value === 'number') {
    const s = String(value);
    return <span class="agents-meta-val" title={s}>{s}</span>;
  }
  let json = '';
  try { json = JSON.stringify(value); } catch { /* circular; leave blank */ }
  return <span class="agents-faint" title={json}>{'{…}'}</span>;
}

const META_PREFIX = 'meta:';

interface ColumnDef { id: string; label: string; }

/** Every column that can be shown: the three built-ins, then one per metadata key. */
function availableColumns(metaKeys: string[]): ColumnDef[] {
  return [
    { id: 'schedule', label: 'Schedule' },
    { id: 'lastRun', label: 'Last run' },
    { id: 'run', label: 'Run now' },
    ...metaKeys.map((k) => ({ id: META_PREFIX + k, label: k })),
  ];
}

function columnCellClass(id: string): string {
  if (id === 'run') return 'is-run';
  if (id === 'lastRun') return 'is-lastrun';
  if (id === 'schedule') return 'is-schedule';
  return 'is-meta';
}

/** Fixed tracks so every row in a card lines up without a shared grid. */
function columnTrack(id: string, size: PageSize): string {
  if (id === 'run') return 'auto';
  if (id === 'schedule') return size === 'wide' ? 'minmax(0, 15rem)' : 'minmax(0, 10rem)';
  if (id === 'lastRun') return size === 'wide' ? 'minmax(0, 17rem)' : size === 'mid' ? 'minmax(0, 11rem)' : 'minmax(0, 8.5rem)';
  return 'minmax(0, 9rem)';
}

/** Phones put the last run under the name (see agents.css), so it takes no track. */
function columnsTemplate(columns: string[], size: PageSize): string {
  const tracked = size === 'narrow' ? columns.filter((id) => id !== 'lastRun') : columns;
  return ['minmax(0, 1fr)', ...tracked.map((id) => columnTrack(id, size)), 'auto'].join(' ');
}

/** Render one column's cell for an agent row. */
function ColumnCell({ id, agent, ctx }: { id: string; agent: AgentRow; ctx: RowCtx }) {
  if (id === 'lastRun') {
    return (
      <span class="agents-lastrun">
        <RecentRunBars runs={ctx.runsFor(agent)} limit={10} />
        <LastRunStatus session={ctx.lastRunFor(agent)} />
      </span>
    );
  }
  if (id === 'schedule') {
    return (
      <span class="agents-row-when">
        <CalendarClock class="agents-row-when-icon" aria-hidden="true" strokeWidth={1.6} />
        <ScheduleText agent={agent} manual="Manual" />
      </span>
    );
  }
  if (id === 'run') return <RunButton agent={agent} />;
  if (id.startsWith(META_PREFIX)) {
    const key = id.slice(META_PREFIX.length);
    return <span class="agents-meta"><span class="agents-meta-key">{key}</span><MetaValue value={agent.metadata?.[key]} /></span>;
  }
  return <span class="agents-faint">—</span>;
}

/** The list's column picker: a checklist in a small popover. */
function ColumnsPicker(props: { columns: ColumnDef[]; active: string[]; onToggle: (id: string) => void }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const closeOutside = (event: MouseEvent) => {
      const el = ref.current;
      if (el?.open && !el.contains(event.target as Node)) el.open = false;
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      const el = ref.current;
      if (event.key !== 'Escape' || !el?.open) return;
      el.open = false;
      el.querySelector('summary')?.focus();
    };
    document.addEventListener('mousedown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, []);
  return (
    <details class="agents-columns" ref={ref}>
      <summary class="agents-tool" title="Choose columns">
        <Columns3 aria-hidden="true" strokeWidth={1.8} />
        <span class="agents-tool-label">Columns</span>
      </summary>
      <div class="agents-columns-pop" role="group" aria-label="Columns">
        {props.columns.map((column) => (
          <label class="agents-columns-item" key={column.id}>
            <input type="checkbox" checked={props.active.includes(column.id)} onChange={() => props.onToggle(column.id)} />
            <span>{column.label}</span>
          </label>
        ))}
      </div>
    </details>
  );
}

const VIEWS: Array<{ id: AgentsView; label: string; icon: ComponentChildren }> = [
  { id: 'tree', label: 'List', icon: <List aria-hidden="true" strokeWidth={1.8} /> },
  { id: 'cards', label: 'Cards', icon: <LayoutGrid aria-hidden="true" strokeWidth={1.8} /> },
  { id: 'graph', label: 'Graph', icon: <Network aria-hidden="true" strokeWidth={1.8} /> },
];

function ViewSwitch(props: { view: AgentsView; onChange: (view: AgentsView) => void }) {
  return (
    <div class="agents-views" role="group" aria-label="Layout">
      {VIEWS.map((v) => (
        <button
          key={v.id}
          type="button"
          class={v.id === props.view ? 'agents-view is-on' : 'agents-view'}
          aria-pressed={v.id === props.view}
          title={`${v.label} view`}
          onClick={() => props.onChange(v.id)}
        >
          {v.icon}
          <span class="agents-view-label">{v.label}</span>
        </button>
      ))}
    </div>
  );
}

function FilterBox(props: { value: string; onChange: (value: string) => void }) {
  return (
    <label class="agents-filter">
      <Search aria-hidden="true" strokeWidth={1.8} />
      <input
        type="search"
        value={props.value}
        onInput={(e) => props.onChange((e.target as HTMLInputElement).value)}
        placeholder="Filter agents"
        aria-label="Filter agents by name, path, model…"
        spellcheck={false}
        autocomplete="off"
      />
      {props.value && (
        <button type="button" class="agents-filter-clear" aria-label="Clear filter" onClick={() => props.onChange('')}>
          <X aria-hidden="true" strokeWidth={2} />
        </button>
      )}
    </label>
  );
}

function GraphLegend(props: { hasEdges: boolean }) {
  return (
    <div class="agent-graph-legend">
      <span class="agent-graph-legend-item">
        <svg width="26" height="8" viewBox="0 0 26 8" aria-hidden="true"><path d="M1 4h24" stroke="currentColor" stroke-width="1.3" fill="none" /></svg>
        delegates to
      </span>
      <span class="agent-graph-legend-item">
        <svg width="26" height="8" viewBox="0 0 26 8" aria-hidden="true"><path d="M1 4h24" stroke="currentColor" stroke-width="1.3" stroke-dasharray="5 4" fill="none" /></svg>
        depends on
      </span>
      <span class="agent-graph-legend-item">
        <span class="agent-graph-legend-entry" aria-hidden="true"></span>
        entry point
      </span>
      {!props.hasEdges && (
        <span class="agent-graph-legend-hint">
          Add <code>dependsOn:</code> or <code>subagents:</code> to show relationships.
        </span>
      )}
    </div>
  );
}

type StatusFilter = 'all' | 'scheduled' | 'look' | 'manual';

/** The tab row's filters, by what the reader can act on. */
const STATUS_FILTERS: Array<{ id: StatusFilter; label: string; tone?: PageTab['tone']; test: (a: AgentRow, last: SessionRow | undefined) => boolean }> = [
  { id: 'all', label: 'All', test: () => true },
  { id: 'scheduled', label: 'Scheduled', test: (a) => Boolean(a.schedule) },
  {
    id: 'look',
    label: 'Needs a look',
    tone: 'waiting',
    test: (_a, last) => {
      const tone = last ? runStatusTone(last.status) : undefined;
      return tone === 'waiting' || tone === 'failed';
    },
  },
  { id: 'manual', label: 'Manual', test: (a) => !a.schedule },
];

function readStatusFilter(value: unknown): StatusFilter {
  return STATUS_FILTERS.some((f) => f.id === value) ? value as StatusFilter : 'all';
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

export default function Agents({ project }: { project?: string } = {}) {
  const scoped = typeof project === 'string' && project.length > 0;
  const location = useLocation();
  const goBack = useSmartBack('/agents');
  // agentuse.io workflow pages link here as ?new=1&workflow=<slug>. The build
  // prompt is fetched by slug (it is too long for a URL), and the dialog waits
  // for it so the objective is filled in before the operator sees the box.
  // ?objective=<text> covers short prompts that fit in a link.
  const workflowSlug = typeof location.query.workflow === 'string' ? location.query.workflow : '';
  const objectiveParam = typeof location.query.objective === 'string' ? location.query.objective : '';
  const [siteObjective, setSiteObjective] = useState<{ slug: string; text: string } | null>(null);
  const [siteObjectiveError, setSiteObjectiveError] = useState<string | null>(null);
  useEffect(() => {
    if (!workflowSlug) return;
    let cancelled = false;
    setSiteObjectiveError(null);
    void fetchSiteWorkflow(workflowSlug).then(
      (workflow) => { if (!cancelled) setSiteObjective({ slug: workflowSlug, text: workflow.prompt }); },
      (caught) => { if (!cancelled) setSiteObjectiveError((caught as Error).message || 'Could not load the workflow from agentuse.io.'); },
    );
    return () => { cancelled = true; };
  }, [workflowSlug]);
  const initialObjective = workflowSlug ? (siteObjective?.slug === workflowSlug ? siteObjective.text : '') : objectiveParam;
  const wantsNew = location.query.new === '1';
  // Hold the auto-open until the site prompt arrives; on failure open empty so
  // the operator can still type, with the reason shown under the title row.
  const autoOpenNew = wantsNew && (!workflowSlug || initialObjective !== '' || siteObjectiveError !== null);
  const { data, error, loading } = useFetch('agents', () => fetchAgents(), { refreshMs: 30_000 });
  const info = useFetch('agents-info', () => fetchInfo(), { refreshMs: 30_000 });
  // ABOUT.md identity (#156): directory path -> display info, keyed
  // `projectId::dir` with '.' for the project root. Missing entries fall back
  // to raw ids and paths, so an about-less deployment renders unchanged.
  const aboutIndex = new Map<string, AboutInfo>();
  for (const d of data?.dirs ?? []) aboutIndex.set(`${d.projectId}::${d.path}`, d.about);
  const aboutOf = (projectId: string, dir: string) => aboutIndex.get(`${projectId}::${dir || '.'}`);
  const projectLabel = (projectId: string) => aboutOf(projectId, '.')?.name ?? projectId;
  useTitle(pageTitle(scoped ? projectLabel(project) : 'Agents'));
  const { isFollowing: isPinned, toggle, keys } = useFollowing();
  const pins: PinApi = { isPinned, toggle };
  const { columns, addColumn, removeColumn } = useAgentColumns();
  const [pageRef, size] = usePageSize();
  // Recent sessions power the "Last run" column (and the live pulse on rows).
  // 30d keeps rarely-run agents from reading as "never ran". Prefer the shared
  // sessions stream over polling, like Home: the hub pushes on a ~2s cadence
  // while anything is running, so a run's dot appears and clears promptly
  // instead of waiting out a poll tick. Polling stays as the fallback for when
  // the stream can't connect (proxies that buffer SSE, older daemons).
  const [streamedSessions, setStreamedSessions] = useState<SessionsPayload | null>(null);
  const [sessionsFallback, setSessionsFallback] = useState(false);
  const fetchedSessions = useFetch(
    'agents-last-runs',
    () => fetchSessions({ window: '30d', detail: 'agents' }),
    sessionsFallback ? { refreshMs: 10_000 } : {}
  );
  useSessionsStream({
    window: '30d',
    agent: undefined,
    status: undefined,
    triage: undefined,
    trigger: undefined,
    approval: undefined,
    detail: 'agents',
    enabled: !sessionsFallback,
    onData: setStreamedSessions,
    onError: () => setSessionsFallback(true),
    onFallback: () => setSessionsFallback(true),
  });
  const sessionRows = (streamedSessions ?? fetchedSessions.data)?.sessions ?? [];
  const { view, setView } = useAgentsView();

  // The filter lives in the URL (?q=) so a filtered view survives refresh and
  // back-navigation and can be shared. Typing keeps local state for instant
  // feedback and mirrors it into the URL with replaceState — no history entry
  // per keystroke, and no router re-render that could steal input focus.
  // The status tab rides along as ?show=, for the same reasons.
  const [filter, setFilter] = useState(location.query.q ?? '');
  const [show, setShow] = useState<StatusFilter>(readStatusFilter(location.query.show));
  const syncUrl = (nextFilter: string, nextShow: StatusFilter) => {
    const base = scoped ? `/agents/${encodeURIComponent(project)}` : '/agents';
    const params = new URLSearchParams();
    const q = nextFilter.trim();
    if (q) params.set('q', q);
    if (nextShow !== 'all') params.set('show', nextShow);
    const search = params.toString();
    history.replaceState(null, '', search ? `${base}?${search}` : base);
  };
  const updateFilter = (value: string) => {
    setFilter(value);
    syncUrl(value, show);
  };
  const updateShow = (value: StatusFilter) => {
    setShow(value);
    syncUrl(filter, value);
  };
  const query = filter.trim().toLowerCase();

  // A scoped view (/agents/:project) narrows every downstream computation —
  // columns, filter counts, pins, groups — to a single project. Distinguish
  // "no such project" from "project loaded but empty" so the empty state reads
  // correctly. The API always returns every agent; scoping is a client filter.
  const allLoaded = useMemo(() => data?.agents ?? [], [data]);
  const projectMissing = scoped && info.data !== null && !info.data.projects.some((item) => item.id === project);
  const loadedAgents = useMemo(
    () => (scoped ? allLoaded.filter((a) => a.projectId === project) : allLoaded),
    [allLoaded, scoped, project],
  );
  // Per-project full row sets for the graph view, memoized so an unrelated
  // re-render here (a keystroke in the filter, a sessions poll) doesn't hand
  // AgentGraphView a fresh array and force it to rebuild every DAG.
  const graphAgentsByProject = useMemo(() => {
    const map = new Map<string, AgentRow[]>();
    for (const agent of loadedAgents) {
      const list = map.get(agent.projectId);
      if (list) list.push(agent);
      else map.set(agent.projectId, [agent]);
    }
    return map;
  }, [loadedAgents]);
  // Column model: built-ins + one per metadata key. `activeColumns` keeps the
  // user's saved order, dropping any metadata column whose key is no longer in
  // the payload. `renderColumns` is what actually renders (narrow screens keep
  // only Last run and Run; the rest live in the ⋯ menu).
  const metaKeys = metadataKeys(loadedAgents);
  const allColumns = availableColumns(metaKeys);
  const allColumnIds = new Set(allColumns.map((c) => c.id));
  const activeColumns = columns.filter((id) => allColumnIds.has(id));
  const renderColumns = size === 'narrow' ? activeColumns.filter((id) => id === 'run' || id === 'lastRun') : activeColumns;
  const gridTemplate = columnsTemplate(renderColumns, size);
  const toggleColumn = (id: string) => (activeColumns.includes(id) ? removeColumn(id) : addColumn(id));
  const runsFor = runHistoryFinder(allLoaded, sessionRows);
  const lastRunFor = (a: AgentRow) => runsFor(a)[0];
  const rowCtx: RowCtx = { pins, columns: renderColumns, runsFor, lastRunFor };
  const allAgents = query ? loadedAgents.filter((a) => matchesAgentFilter(a, query)) : loadedAgents;
  const activeFilter = STATUS_FILTERS.find((f) => f.id === show) ?? STATUS_FILTERS[0]!;
  const includeAgent = (a: AgentRow) => activeFilter.test(a, lastRunFor(a));
  const shownAgents = show === 'all' ? allAgents : allAgents.filter(includeAgent);
  const statusTabs: PageTab[] = STATUS_FILTERS.map((f) => ({
    id: f.id,
    label: f.label,
    tone: f.tone,
    count: allAgents.filter((a) => f.test(a, lastRunFor(a))).length,
  }));
  const noProjects = info.data?.projects.length === 0;
  const byProject = new Map<string, AgentRow[]>();
  for (const agent of shownAgents) {
    const list = byProject.get(agent.projectId);
    if (list) list.push(agent);
    else byProject.set(agent.projectId, [agent]);
  }
  const errors = (data?.errors ?? []).filter((e) => !scoped || e.projectId === project);
  const railItems = !scoped
    ? [...byProject.entries()].map(([projectId, agents]) => ({ id: projectAnchor(projectId), label: projectLabel(projectId), count: agents.length }))
    : [];

  // Followed agents in the order they were followed, skipping any that no
  // longer exist in the served set (scoped views only resolve this project's).
  const byKey = new Map<string, AgentRow>(shownAgents.map((a) => [`${a.projectId}::${a.path}`, a]));
  const pinnedAgents = keys.map((k) => byKey.get(k)).filter((a): a is AgentRow => a !== undefined);

  const filterActive = query.length > 0 || show !== 'all';
  // A phone opens on the agents you follow plus ways in (a status, a
  // department, everything); each one is its own screen.
  const isPhone = useIsPhone();
  const browse = typeof location.query.browse === 'string' ? location.query.browse : '';
  const phoneBrowse = isPhone && !scoped && !filterActive && browse === '' && view !== 'graph';
  const phoneBack = isPhone && !scoped && (show !== 'all' || browse !== '')
    ? () => { updateShow('all'); location.route('/agents'); }
    : undefined;
  const projectCounts = new Map<string, number>();
  for (const agent of loadedAgents) projectCounts.set(agent.projectId, (projectCounts.get(agent.projectId) ?? 0) + 1);
  const phoneBrowseList = (
    <>
      <ListLabel>Browse</ListLabel>
      <RowList>
        {statusTabs.filter((tab) => tab.id !== 'all').map((tab) => (
          <LinkRow key={tab.id} tone={tab.tone} title={tab.label} end={tab.count} onClick={() => updateShow(readStatusFilter(tab.id))} />
        ))}
        <LinkRow title={`By ${term('project')}`} sub={plural(projectCounts.size, term('project'))} href="/agents?browse=departments" />
        <LinkRow title="All agents" end={loadedAgents.length} href="/agents?browse=all" />
      </RowList>
    </>
  );
  const phoneDepartments = (
    <RowList>
      {[...projectCounts.entries()].sort(([a], [b]) => projectLabel(a).localeCompare(projectLabel(b))).map(([projectId, count]) => (
        <LinkRow key={projectId} title={projectLabel(projectId)} end={count} href={agentsProjectHref(projectId)} />
      ))}
    </RowList>
  );
  const subtitle = !data
    ? (loading ? 'Loading…' : undefined)
    : scoped
      ? projectLabel(project)
      : filterActive
        ? `${shownAgents.length} of ${plural(loadedAgents.length, 'agent')}`
        : plural(loadedAgents.length, 'agent');
  const emptyMsg = query.length > 0
    ? `No agents match “${filter.trim()}”${show === 'all' ? '' : ` in ${activeFilter.label}`}.`
    : show !== 'all'
      ? `No agents in ${activeFilter.label}.`
      : projectMissing
        ? `No ${term('project')} “${project}” is loaded here.`
        : scoped
          ? `This ${term('project')} has no agents.`
          : 'No agents loaded yet.';
  const clearFilters = () => {
    setFilter('');
    setShow('all');
    syncUrl('', 'all');
  };
  const about = scoped ? aboutOf(project, '.') : undefined;
  const liveCount = (agents: AgentRow[]) => agents.filter((a) => isRunningStatus(lastRunFor(a)?.status)).length;
  const hasAgents = loadedAgents.length > 0;

  const projectMeta = (projectId: string, agents: AgentRow[]) => {
    const live = liveCount(agents);
    const projectAbout = aboutOf(projectId, '.');
    return (
      <>
        {live > 0 && <StatusPill tone="running">{live} running</StatusPill>}
        {!scoped && projectAbout?.description && <span class="agents-group-desc">{projectAbout.description}</span>}
        {!scoped && <a class="ui-link" href={agentsProjectHref(projectId)} aria-label={`Open ${projectLabel(projectId)} ${term('project')}`}>Open <span aria-hidden="true">→</span></a>}
      </>
    );
  };
  const projectTitle = (projectId: string) => (
    scoped
      ? projectLabel(projectId)
      : <a href={agentsProjectHref(projectId)} {...(aboutOf(projectId, '.')?.name ? { title: projectId } : {})}>{projectLabel(projectId)}</a>
  );

  const projectSection = (projectId: string, agents: AgentRow[]) => {
    const groups = directoryGroups(agents, (dir) => aboutOf(projectId, dir));
    if (view === 'cards') {
      return (
        <section class="agents-gallery" id={projectAnchor(projectId)} key={projectId}>
          <header class="agents-gallery-head">
            <h2 class="agents-gallery-title">{projectTitle(projectId)}<span class="ui-card-count">{agents.length}</span></h2>
            <div class="agents-gallery-meta">{projectMeta(projectId, agents)}</div>
          </header>
          <AgentShelves groups={groups} ctx={rowCtx} projectId={projectId} />
        </section>
      );
    }
    return (
      <Card
        key={projectId}
        id={projectAnchor(projectId)}
        class={view === 'graph' ? 'agents-group is-graph' : 'agents-group'}
        title={projectTitle(projectId)}
        count={agents.length}
        meta={projectMeta(projectId, agents)}
      >
        {view === 'graph'
          // The graph gets the project's FULL row set (not the filtered
          // slice): removing rows would sever edges. It applies the same
          // filters itself, hiding tiles with no match outright and dimming
          // non-matching nodes inside the tiles that survive.
          ? <div class="ui-card-body"><AgentGraphView agents={graphAgentsByProject.get(projectId) ?? NO_AGENTS} query={query} include={show === 'all' ? undefined : includeAgent} lastRunFor={lastRunFor} /></div>
          : <AgentList agents={[...agents].sort(byName)} groups={groups} ctx={rowCtx} template={gridTemplate} />}
      </Card>
    );
  };

  const following = pinnedAgents.length > 0 && view !== 'graph' && (
    view === 'cards'
      ? (
        <section class="agents-gallery is-following">
          <header class="agents-gallery-head">
            <h2 class="agents-gallery-title"><FollowStar filled class="agents-gallery-star" />Following<span class="ui-card-count">{pinnedAgents.length}</span></h2>
          </header>
          <CardGrid agents={pinnedAgents} ctx={rowCtx} showProject={!scoped} />
        </section>
      )
      : (
        <Card class="agents-group is-following" title={<><FollowStar filled class="agents-gallery-star" />Following</>} count={pinnedAgents.length}>
          <AgentList agents={pinnedAgents} ctx={rowCtx} template={gridTemplate} showProject={!scoped} />
        </Card>
      )
  );

  return (
    <div class={`agents-page is-${view === 'tree' ? 'list' : view}${phoneBrowse || (isPhone && browse === 'departments' && !scoped) ? ' is-phone-browse' : ''}`} data-size={size} ref={pageRef}>
      <PageHead
        title={isPhone && browse === 'departments' && !scoped ? `By ${term('project')}` : 'Agents'}
        subtitle={subtitle}
        {...(scoped ? { backHref: '/agents', onBack: goBack, backLabel: 'All agents' } : {})}
        {...(phoneBack ? { onBack: phoneBack, backLabel: 'All agents' } : {})}
      />
      <PageTabs
        class="agents-tabs"
        label="Show agents"
        cta={!noProjects && !projectMissing
          // ?new=1 is the command palette's "New agent" action landing here.
          ? <NewAgentButton {...(scoped ? { initialProjectId: project } : {})} {...(autoOpenNew ? { autoOpen: true } : {})} {...(initialObjective ? { initialObjective } : {})} />
          : undefined}
        tabs={hasAgents ? statusTabs : []}
        active={show}
        onSelect={(id) => updateShow(readStatusFilter(id))}
        end={hasAgents
          ? (
            <>
              <FilterBox value={filter} onChange={updateFilter} />
              {view === 'tree' && size !== 'narrow' && <ColumnsPicker columns={allColumns} active={activeColumns} onToggle={toggleColumn} />}
              <ViewSwitch view={view} onChange={setView} />
            </>
          )
          : undefined}
      />
      <PageWell class="agents-well">
        <div class="well-stack">
          {siteObjectiveError && <InlineError>{siteObjectiveError} Describe the agent yourself instead.</InlineError>}
          {error && <InlineError>Failed to load agents: {error.message}</InlineError>}
          {errors.length > 0 && (
            <details class="agents-issues">
              <summary class="agents-issues-badge"><span aria-hidden="true">◆</span>{errors.length} failed to parse</summary>
              <div class="agents-issues-list">
                <ul>{errors.map((err) => <li key={`${err.projectId}/${err.path}`}><code>{err.projectId}/{err.path}</code><span class="msg">{err.message.split('\n')[0]}</span></li>)}</ul>
              </div>
            </details>
          )}
          {about && (about.description || about.owner || about.body) && (
            // The scoped view is the project's detail surface: the ABOUT.md
            // description, owner, and body render here (#156).
            <Card class="agents-about" title={`About this ${term('project')}`} meta={about.owner}>
              <div class="ui-card-body">
                {about.description && <p class="agents-about-line">{about.description}</p>}
                {about.body && (
                  <details class="agents-about-more">
                    <summary>Read more</summary>
                    <LogContent value={about.body} forceMarkdown />
                  </details>
                )}
              </div>
            </Card>
          )}
          {view === 'graph' && hasAgents && (
            <GraphLegend hasEdges={loadedAgents.some((a) => (a.subagents?.length ?? 0) > 0 || (a.dependsOn?.length ?? 0) > 0)} />
          )}
          {browse !== 'departments' && following}
          {phoneBrowse
            ? phoneBrowseList
            : isPhone && browse === 'departments' && !scoped
              ? phoneDepartments
              : noProjects && !scoped
            ? <Card><div class="agents-empty">No {term('project', 2)} loaded. <a class="ui-link" href="/settings">Add one in Settings</a>, or ask your coding agent to make one.</div></Card>
            : byProject.size === 0
              ? (
                <Card>
                  {loading && !data
                    ? <Loading label="Loading agents…" rows={8} />
                    : (
                      <div class="agents-empty">
                        {emptyMsg}
                        {filterActive && !projectMissing && (
                          <button type="button" class="ui-btn is-small" onClick={clearFilters}>Show all agents</button>
                        )}
                        {!filterActive && !projectMissing && (
                          <a class="ui-link" href="/">How to make one</a>
                        )}
                      </div>
                    )}
                </Card>
              )
              : [...byProject.entries()].map(([projectId, agents]) => projectSection(projectId, agents))}
        </div>
      </PageWell>
      <GroupRail items={railItems} roomy={size === 'wide'} />
    </div>
  );
}
