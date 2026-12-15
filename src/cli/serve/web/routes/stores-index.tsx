import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { Database } from 'lucide-preact';
import { fetchStores, type StoresIndexPayload } from '../lib/api';
import { useFetch } from '../hooks/use-fetch';
import { useTitle } from '../hooks/use-title';
import { Loading } from '../components/loading';
import { ErrorBanner, InlineError } from '../components/error-banner';
import { ListFilter } from '../components/list-filter';
import { Card, PageHead, PageWell, StatusPill } from '../components/page-chrome';
import { formatApprovalTime, formatRelativeTime, storeNeedsAttention } from '../lib/format';
import { storeFlags } from '../lib/store-view';
import { pageTitle } from '../lib/brand';
import type { StoreBrowserSummary } from '../../stores';
import { StoreItemsPanel } from './store-items';

type Segment = 'all' | 'attention' | 'pipelines' | 'quiet';
export type StoresMode = 'index' | 'store' | 'item';

export interface StoreSelection {
  name: string;
  project?: string | undefined;
}

/** Nothing written in a month: shelved rather than in use. */
const QUIET_MS = 30 * 24 * 60 * 60 * 1000;

export function isQuietStore(store: StoreBrowserSummary, now: number): boolean {
  return !store.updatedAt || now - store.updatedAt > QUIET_MS;
}

function storeKey(store: StoreBrowserSummary): string {
  return `${store.projectId}:${store.name}`;
}

export function storeHref(name: string, project: string | undefined): string {
  return `/stores/${encodeURIComponent(name)}${project ? `?project=${encodeURIComponent(project)}` : ''}`;
}

// Opening a store remounts the route, so the list keeps its last answer, its
// filter and its scroll position here and does not flash empty or start over.
const listCache = new Map<string, StoresIndexPayload>();
let listScrollTop: number | null = null;
const listView: { segment: Segment; query: string; showQuiet: boolean } = { segment: 'all', query: '', showQuiet: false };

function needsAttention(store: StoreBrowserSummary): boolean {
  return store.display === 'pipeline' && storeNeedsAttention(store.statusCounts);
}

function StoreFlag({ store, now }: { store: StoreBrowserSummary; now: number }) {
  if (store.display === 'pipeline') {
    const flags = storeFlags(store.statusCounts);
    if (flags.waiting > 0) return <span class="store-row-flag"><StatusPill tone="waiting">{flags.waiting.toLocaleString()} waiting</StatusPill></span>;
    if (flags.blocked > 0) return <span class="store-row-flag"><StatusPill tone="failed">{flags.blocked.toLocaleString()} blocked</StatusPill></span>;
    if (flags.open > 0) return <span class="store-row-flag"><StatusPill tone="running">{flags.open.toLocaleString()} open</StatusPill></span>;
  }
  if (isQuietStore(store, now)) return <span class="store-row-flag store-quiet">Quiet</span>;
  return null;
}

function StoreRow({ store, href, selected, now }: { store: StoreBrowserSummary; href: string; selected: boolean; now: number }) {
  return (
    <a class={`store-row${selected ? ' is-selected' : ''}`} href={href} aria-current={selected ? 'page' : undefined}>
      <Database class="store-row-icon" aria-hidden="true" strokeWidth={1.7} />
      <span class="store-row-name">{store.name}</span>
      <span class="store-row-meta">
        {store.itemCount.toLocaleString()} item{store.itemCount === 1 ? '' : 's'}
        {' · '}
        <span title={store.updatedAt ? formatApprovalTime(store.updatedAt) : 'Never written'}>
          {store.updatedAt ? formatRelativeTime(store.updatedAt) : 'never written'}
        </span>
      </span>
      <StoreFlag store={store} now={now} />
    </a>
  );
}

function StoreList(props: {
  data: StoresIndexPayload | null;
  error: Error | null;
  loading: boolean;
  visible: StoreBrowserSummary[];
  collapsed: StoreBrowserSummary[];
  selectedKey: string | undefined;
  segment: Segment;
  onSegment: (segment: Segment) => void;
  query: string;
  onQuery: (query: string) => void;
  onShowQuiet: () => void;
  now: number;
}) {
  const { data, visible, collapsed, selectedKey, segment, now } = props;
  const stores = data?.stores ?? [];
  const multiProject = data?.multiProject ?? false;
  const scroller = useRef<HTMLDivElement>(null);

  const counts: Record<Segment, number> = {
    all: stores.length,
    attention: stores.filter(needsAttention).length,
    pipelines: stores.filter((store) => store.display === 'pipeline').length,
    quiet: stores.filter((store) => isQuietStore(store, now)).length,
  };

  const groups = useMemo(() => {
    if (!multiProject) return [{ projectId: '', list: visible }];
    const byProject = new Map<string, StoreBrowserSummary[]>();
    for (const store of visible) {
      const list = byProject.get(store.projectId);
      if (list) list.push(store);
      else byProject.set(store.projectId, [store]);
    }
    return [...byProject.entries()].map(([projectId, list]) => ({ projectId, list }));
  }, [visible, multiProject]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || !data) return;
    if (listScrollTop !== null) {
      element.scrollTop = listScrollTop;
      return;
    }
    const row = element.querySelector<HTMLElement>('.store-row.is-selected');
    if (!row) return;
    const offset = row.getBoundingClientRect().top - element.getBoundingClientRect().top;
    if (offset > element.clientHeight - row.offsetHeight) element.scrollTop = offset - element.clientHeight / 3;
  }, [Boolean(data)]);

  const seg = (id: Segment, label: string) => (
    <button type="button" class={`store-seg${segment === id ? ' is-active' : ''}${id === 'attention' ? ' tone-waiting' : ''}`} aria-pressed={segment === id} onClick={() => props.onSegment(id)}>
      {id === 'attention' && <span class="store-seg-glyph" aria-hidden="true">◆</span>}
      {label}<span class="store-seg-count">{counts[id]}</span>
    </button>
  );

  return (
    <Card title="Stores" count={data ? stores.length : undefined} class="stores-list-card">
      {props.error && <InlineError>Failed to load stores: {props.error.message}</InlineError>}
      {data && <ErrorBanner errors={data.errors} />}
      {stores.length > 0 && (
        <div class="stores-list-tools">
          <ListFilter value={props.query} onInput={props.onQuery} placeholder="Filter stores…" label="Filter stores" />
          <div class="store-segs" role="group" aria-label="Show stores">
            {seg('all', 'All')}
            {seg('attention', 'Needs attention')}
            {seg('pipelines', 'Pipelines')}
            {seg('quiet', 'Quiet')}
          </div>
        </div>
      )}
      <div class="stores-list-body" ref={scroller} onScroll={(event) => { listScrollTop = (event.currentTarget as HTMLDivElement).scrollTop; }}>
        {props.loading && !data && <Loading label="Loading stores…" rows={8} />}
        {data && stores.length === 0 && <p class="stores-empty">No stores yet. Agents create them the first time they save data.</p>}
        {data && stores.length > 0 && visible.length === 0 && collapsed.length === 0 && <p class="stores-empty">Nothing matches this filter.</p>}
        {groups.filter((group) => group.list.length > 0).map((group) => (
          <section class="stores-group" key={group.projectId} aria-label={group.projectId || undefined}>
            {multiProject && (
              <h3 class="stores-group-title"><span>{group.projectId}</span><span class="stores-group-count">{group.list.length}</span></h3>
            )}
            {group.list.map((store) => (
              <StoreRow
                key={storeKey(store)}
                store={store}
                href={storeHref(store.name, multiProject ? store.projectId : undefined)}
                selected={storeKey(store) === selectedKey}
                now={now}
              />
            ))}
          </section>
        ))}
        {collapsed.length > 0 && (
          <div class="stores-quiet-row">
            <span class="stores-quiet-note">
              {collapsed.length} quiet store{collapsed.length === 1 ? '' : 's'}, nothing written in 30+ days
              <span class="stores-quiet-names">{collapsed.map((store) => store.name).join(', ')}</span>
            </span>
            <button type="button" class="ui-btn is-small is-ghost" onClick={props.onShowQuiet}>Show</button>
          </div>
        )}
      </div>
    </Card>
  );
}

/**
 * The stores page frame: the list of stores on the left, the chosen store or
 * item on the right. All three routes render it, so a store or item link keeps
 * the list in place. On narrow windows only one side shows at a time.
 */
export function StoresLayout(props: {
  mode: StoresMode;
  selected?: StoreSelection | undefined;
  detail: (first: StoreBrowserSummary | undefined, multiProject: boolean) => ComponentChildren;
}) {
  const location = useLocation();
  const listProject = props.mode === 'index' ? location.query.project || undefined : undefined;
  const cacheKey = listProject ?? '';
  const now = Date.now();

  const fetched = useFetch(`stores:${cacheKey}`, () => fetchStores(listProject));
  if (fetched.data) listCache.set(cacheKey, fetched.data);
  const data = fetched.data ?? listCache.get(cacheKey) ?? null;

  const [segment, setSegment] = useState<Segment>(listView.segment);
  const [query, setQuery] = useState(listView.query);
  const [showQuiet, setShowQuiet] = useState(listView.showQuiet);
  useEffect(() => { Object.assign(listView, { segment, query, showQuiet }); }, [segment, query, showQuiet]);

  const stores = data?.stores ?? [];
  const multiProject = data?.multiProject ?? false;

  const needle = query.trim().toLowerCase();
  const filtered = stores.filter((store) => {
    if (segment === 'attention' && !needsAttention(store)) return false;
    if (segment === 'pipelines' && store.display !== 'pipeline') return false;
    if (segment === 'quiet' && !isQuietStore(store, now)) return false;
    return !needle || [store.name, store.projectId, ...store.types].some((value) => value.toLowerCase().includes(needle));
  });
  // Quiet stores are shelved, so they fold into one row unless the reader
  // asked for them, through the segment or by opening the row.
  // The store that is open always keeps its row.
  const isOpen = (store: StoreBrowserSummary) => Boolean(props.selected && store.name === props.selected.name
    && (!multiProject || !props.selected.project || store.projectId === props.selected.project));
  const folded = (store: StoreBrowserSummary) => segment !== 'quiet' && !showQuiet && isQuietStore(store, now) && !isOpen(store);
  const visible = filtered.filter((store) => !folded(store));
  const collapsed = filtered.filter(folded);

  const first = visible[0];
  const selectedStore = props.selected
    ? stores.find(isOpen)
    : first;
  const selectedKey = selectedStore
    ? storeKey(selectedStore)
    : props.selected ? `${props.selected.project ?? ''}:${props.selected.name}` : undefined;

  return (
    <div class={`stores-page is-${props.mode}`}>
      <PageHead title="Stores" subtitle={data ? `${stores.length.toLocaleString()} store${stores.length === 1 ? '' : 's'}` : undefined} />
      <PageWell class="stores-well">
        <StoreList
          data={data}
          error={fetched.error}
          loading={fetched.loading}
          visible={visible}
          collapsed={collapsed}
          selectedKey={selectedKey}
          segment={segment}
          onSegment={setSegment}
          query={query}
          onQuery={setQuery}
          onShowQuiet={() => setShowQuiet(true)}
          now={now}
        />
        <div class="stores-detail">{props.detail(first, multiProject)}</div>
      </PageWell>
    </div>
  );
}

export default function StoresIndex() {
  useTitle(pageTitle('Stores'));
  return (
    <StoresLayout
      mode="index"
      detail={(first, multiProject) => first
        ? <StoreItemsPanel key={storeKey(first)} storeName={first.name} project={multiProject ? first.projectId : undefined} />
        : null}
    />
  );
}
