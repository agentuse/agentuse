import { useEffect, useMemo, useState } from 'preact/hooks';
import { useLocation, useRoute } from 'preact-iso';
import { ArrowLeft } from 'lucide-preact';
import { fetchStoreRows } from '../lib/api';
import { useFetch } from '../hooks/use-fetch';
import { useTitle } from '../hooks/use-title';
import { Loading } from '../components/loading';
import { ErrorBanner, InlineError } from '../components/error-banner';
import { ListFilter } from '../components/list-filter';
import { StoreTable, type StoreTableColumn } from '../components/store-table';
import { CopyButton } from '../components/copy-button';
import { StatusPill } from '../components/page-chrome';
import { formatApprovalTime, formatRelativeTime, shortAgentName, storeItemPreview, storeItemTitle } from '../lib/format';
import { mergeStoreSummaries } from '../../../../store/display';
import { pipelineOrder, readStoreView, statusTone, writeStoreView, type StoreViewChoice } from '../lib/store-view';
import { pageTitle } from '../lib/brand';
import type { StoreItem } from '../../../../store/types';
import { StoresLayout } from './stores-index';

interface ItemRow {
  projectId: string;
  item: StoreItem;
}

/** Cards a pipeline column shows before the rest become a "more" link into the table. */
const COLUMN_CARDS = 5;
/** Past this many writers the footer names a count instead of a list. */
const MAX_NAMED_AGENTS = 3;
const NO_STATUS = '';

function haystack(row: ItemRow): string {
  const item = row.item;
  return [
    storeItemTitle(item),
    item.id,
    item.type ?? '',
    item.status ?? '',
    item.createdBy ?? '',
    ...(item.tags ?? []),
    JSON.stringify(item.data ?? {}),
  ].join(' ').toLowerCase();
}

function writtenBy(agents: string[]): string | null {
  if (agents.length === 0) return null;
  const names = agents.map(shortAgentName);
  if (names.length > MAX_NAMED_AGENTS) return `Written by ${names.length} agents.`;
  return `Written by ${names.slice(0, -1).join(', ')}${names.length > 1 ? ' and ' : ''}${names[names.length - 1]}.`;
}

function updatedAt(item: StoreItem): number {
  return Date.parse(item.updatedAt) || 0;
}

function PipelineBoard(props: {
  rows: ItemRow[];
  order: string[];
  highlight: string | undefined;
  itemHref: (row: ItemRow) => string;
  onMore: (status: string) => void;
}) {
  const columns = useMemo(() => {
    const byStatus = new Map<string, ItemRow[]>();
    for (const row of props.rows) {
      const status = row.item.status ?? NO_STATUS;
      const list = byStatus.get(status);
      if (list) list.push(row);
      else byStatus.set(status, [row]);
    }
    return [...props.order, NO_STATUS]
      .filter((status) => byStatus.has(status))
      .map((status) => ({ status, rows: byStatus.get(status)! }));
  }, [props.rows, props.order]);

  return (
    <div class="pipe-board" style={{ '--pipe-columns': columns.length }}>
      {columns.map(({ status, rows }) => {
        const tone = status ? statusTone(status) : 'neutral';
        const loud = tone === 'waiting' || tone === 'failed';
        return (
          <section key={status} class={`pipe-col tone-${tone}`} aria-label={`${status || 'No status'}, ${rows.length} items`}>
            <h3 class="pipe-col-head">
              {loud && <span class="pipe-col-glyph" aria-hidden="true">{tone === 'waiting' ? '◆' : '×'}</span>}
              <span class="pipe-col-name">{status || 'No status'}</span>
              <span class="pipe-col-count">{rows.length.toLocaleString()}</span>
            </h3>
            {rows.slice(0, COLUMN_CARDS).map((row) => {
              const sub = [row.item.type, formatRelativeTime(updatedAt(row.item))].filter(Boolean).join(' · ');
              return (
                <a
                  key={`${row.projectId}:${row.item.id}`}
                  class={`pipe-card${props.highlight === row.item.id ? ' is-highlighted' : ''}`}
                  href={props.itemHref(row)}
                  data-store-item-id={row.item.id}
                >
                  <span class="pipe-card-title">{storeItemTitle(row.item)}</span>
                  <span class="pipe-card-sub" title={formatApprovalTime(updatedAt(row.item))}>{sub}</span>
                </a>
              );
            })}
            {rows.length > COLUMN_CARDS && (
              <button type="button" class="pipe-more" onClick={() => props.onMore(status)}>
                + {(rows.length - COLUMN_CARDS).toLocaleString()} more
              </button>
            )}
          </section>
        );
      })}
    </div>
  );
}

/** One store's card: its items as a pipeline (columns by status) or a table, with filters. */
export function StoreItemsPanel(props: {
  storeName: string;
  project: string | undefined;
  highlight?: string | undefined;
  initialQuery?: string | undefined;
  initialAgent?: string | undefined;
  /** Shown on narrow windows, where the store list is not beside the card. */
  backHref?: string | undefined;
}) {
  const location = useLocation();
  const { storeName, project, highlight } = props;

  const { data, error, loading } = useFetch(
    `store-items:${storeName}:${project ?? ''}`,
    () => fetchStoreRows(storeName, project)
  );

  const multiProject = data?.multiProject ?? false;
  const [query, setQuery] = useState(props.initialQuery ?? '');
  const [status, setStatus] = useState('');
  const [type, setType] = useState('');
  const [agent, setAgent] = useState(props.initialAgent ?? '');
  const [view, setView] = useState<StoreViewChoice>(() => readStoreView(project, storeName));

  const summary = useMemo(() => mergeStoreSummaries((data?.rows ?? []).map((group) => ({
    display: group.display,
    statusCounts: group.statusCounts,
    typeCounts: group.typeCounts,
    agents: group.agents,
  }))), [data]);

  const order = useMemo(() => pipelineOrder(summary.statusCounts), [summary]);
  const canPipeline = order.length > 0;
  const display = !canPipeline ? 'table' : view === 'auto' ? summary.display : view;

  const allRows: ItemRow[] = useMemo(() => (data?.rows ?? [])
    .flatMap((group) => group.items.map((item) => ({ projectId: group.projectId, item })))
    .sort((a, b) => updatedAt(b.item) - updatedAt(a.item)
      || storeItemTitle(a.item).localeCompare(storeItemTitle(b.item))
      || a.projectId.localeCompare(b.projectId)), [data]);

  const activeStatus = display === 'table' ? status : '';
  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return allRows.filter((row) => {
      if (activeStatus && row.item.status !== activeStatus) return false;
      if (type && row.item.type !== type) return false;
      if (agent && row.item.createdBy !== agent) return false;
      return !needle || haystack(row).includes(needle);
    });
  }, [allRows, query, activeStatus, type, agent]);

  useEffect(() => {
    if (!highlight || !data) return;
    const target = document.querySelector(`[data-store-item-id="${CSS.escape(highlight)}"]`);
    if (target) requestAnimationFrame(() => target.scrollIntoView({ block: 'center' }));
  }, [highlight, data, display]);

  const itemHref = (row: ItemRow): string => {
    const params = new URLSearchParams();
    if (multiProject) params.set('project', row.projectId);
    return `/stores/${encodeURIComponent(storeName)}/${encodeURIComponent(row.item.id)}${params.toString() ? `?${params.toString()}` : ''}`;
  };

  const columns: Array<StoreTableColumn<ItemRow>> = [
    {
      key: 'item',
      label: 'Item',
      sortValue: (row) => storeItemTitle(row.item),
      render: (row) => (
        <span class="title-cell">
          <a href={itemHref(row)}>{storeItemTitle(row.item)}</a>
          {storeItemPreview(row.item) && <span class="preview">{storeItemPreview(row.item)}</span>}
        </span>
      ),
    },
    ...(canPipeline ? [{
      key: 'status',
      label: 'Status',
      sortValue: (row: ItemRow) => row.item.status ?? '',
      render: (row: ItemRow) => row.item.status
        ? <StatusPill tone={statusTone(row.item.status)}>{row.item.status}</StatusPill>
        : <span class="muted">—</span>,
    }] : []),
    {
      key: 'type',
      label: 'Type',
      sortValue: (row) => row.item.type ?? '',
      render: (row) => row.item.type ? <span class="type-cell">{row.item.type}</span> : <span class="muted">—</span>,
    },
    {
      key: 'created-by',
      label: 'Created by',
      sortValue: (row) => row.item.createdBy ?? '',
      render: (row) => row.item.createdBy
        ? <span class="agent-cell" title={row.item.createdBy}>{shortAgentName(row.item.createdBy)}</span>
        : <span class="muted">unknown</span>,
    },
    {
      key: 'updated',
      label: 'Updated',
      type: 'number',
      sortValue: (row) => updatedAt(row.item),
      render: (row) => <span class="updated" title={formatApprovalTime(updatedAt(row.item))}>{formatRelativeTime(updatedAt(row.item))}</span>,
    },
    {
      key: 'id',
      label: 'ID',
      sortValue: (row) => row.item.id,
      render: (row) => (
        <span class="id-cell">
          <span class="id-tail" title={row.item.id}>…{row.item.id.slice(-7)}</span>
          <CopyButton text={row.item.id} label="item ID" />
        </span>
      ),
    },
  ];

  const types = Object.keys(summary.typeCounts).sort();
  const lastWrite = allRows.length > 0 ? updatedAt(allRows[0]!.item) : undefined;
  const projects = multiProject ? (data?.rows ?? []).map((group) => group.projectId) : [];

  const chooseView = (choice: StoreViewChoice) => {
    setView(choice);
    writeStoreView(project, storeName, choice);
  };
  const showMore = (more: string) => {
    setView('table');
    setStatus(more);
  };

  const select = (label: string, value: string, onChange: (value: string) => void, options: Array<{ value: string; label: string }>) => (
    <select class="store-select" aria-label={label} value={value} onChange={(event) => onChange((event.currentTarget as HTMLSelectElement).value)}>
      {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  );

  const footer = [writtenBy(summary.agents), rows.length !== allRows.length ? `Showing ${rows.length.toLocaleString()} of ${allRows.length.toLocaleString()}.` : null]
    .filter(Boolean).join(' ');

  return (
    <section class="ui-card store-card" aria-label={storeName}>
      <header class="store-card-head">
        {props.backHref && (
          <a class="store-card-back" href={props.backHref} aria-label="All stores" title="All stores"><ArrowLeft aria-hidden="true" strokeWidth={1.8} /></a>
        )}
        <div class="store-card-title">
          <h2 class="store-card-name">{storeName}</h2>
          <span class="store-card-meta">
            {data
              ? <>
                {allRows.length.toLocaleString()} item{allRows.length === 1 ? '' : 's'}
                {lastWrite ? <> · updated <span title={formatApprovalTime(lastWrite)}>{formatRelativeTime(lastWrite)}</span></> : null}
                {projects.length > 0 && <> · {projects.join(', ')}</>}
              </>
              : loading ? 'Loading…' : null}
          </span>
        </div>
        {data && allRows.length > 0 && (
          <div class="store-card-actions">
            <span class="seg-switch" role="group" aria-label="View">
              <button
                type="button"
                aria-pressed={display === 'pipeline'}
                disabled={!canPipeline}
                title={canPipeline ? 'Columns by status' : 'Items here have no status'}
                onClick={() => chooseView('pipeline')}
              >Pipeline</button>
              <button type="button" aria-pressed={display === 'table'} onClick={() => chooseView('table')}>Table</button>
            </span>
            <CopyButton class="store-copy" text={JSON.stringify(allRows.map((row) => row.item), null, 2)} label="store JSON" variant="button">Copy as JSON</CopyButton>
          </div>
        )}
      </header>
      {error && <InlineError>Failed to load store: {error.message}</InlineError>}
      {data && <ErrorBanner errors={data.errors} />}

      {data && allRows.length > 0 && (
        <div class="store-card-tools">
          <ListFilter value={query} onInput={setQuery} placeholder="Filter by title, tag, or field…" label="Filter items" />
          {display === 'table' && canPipeline && select('Status', status, setStatus, [
            { value: '', label: 'All statuses' },
            ...order.map((slice) => ({ value: slice.status, label: `${slice.status} (${slice.count.toLocaleString()})` })),
          ])}
          {types.length > 1 && select('Type', type, setType, [
            { value: '', label: 'All types' },
            ...types.map((value) => ({ value, label: value })),
          ])}
          {summary.agents.length > 1 && select('Created by', agent, setAgent, [
            { value: '', label: 'All agents' },
            ...summary.agents.map((value) => ({ value, label: shortAgentName(value) })),
          ])}
        </div>
      )}

      <div class="store-card-body">
        {loading && !data && <Loading label="Loading items…" rows={6} />}
        {data && allRows.length === 0 && <p class="stores-empty">No items in this store yet.</p>}
        {data && allRows.length > 0 && rows.length === 0 && <p class="stores-empty">Nothing matches this filter.</p>}
        {data && rows.length > 0 && display === 'pipeline' && (
          <PipelineBoard rows={rows} order={order.map((slice) => slice.status)} highlight={highlight} itemHref={itemHref} onMore={showMore} />
        )}
        {data && rows.length > 0 && display === 'table' && (
          <StoreTable
            columns={columns}
            rows={rows}
            defaultSortKey="updated"
            defaultSortDirection="desc"
            rowKey={(row) => `${row.projectId}:${row.item.id}`}
            rowProps={(row) => ({
              id: `store-item-${row.item.id}`,
              class: `clickable${highlight === row.item.id ? ' highlighted' : ''}`,
              'data-store-item-id': row.item.id,
              onClick: (event: MouseEvent) => {
                const target = event.target as Element;
                if (target.closest('a, button')) return;
                location.route(itemHref(row));
              },
            })}
          />
        )}
      </div>
      {data && allRows.length > 0 && footer && <p class="store-card-foot">{footer}</p>}
    </section>
  );
}

export default function StoreItems() {
  const { params } = useRoute();
  const location = useLocation();
  const storeName = decodeURIComponent(params.store ?? '');
  const project = location.query.project || undefined;

  useTitle(pageTitle('Stores', storeName));

  return (
    <StoresLayout
      mode="store"
      selected={{ name: storeName, project }}
      detail={() => (
        <StoreItemsPanel
          storeName={storeName}
          project={project}
          highlight={location.query.highlight || undefined}
          // `q` and `agent` seed the filters from a deep link (an agent's
          // results tile lands here narrowed to its own records of one metric).
          initialQuery={location.query.q || undefined}
          initialAgent={location.query.agent || undefined}
          backHref="/stores"
        />
      )}
    />
  );
}
