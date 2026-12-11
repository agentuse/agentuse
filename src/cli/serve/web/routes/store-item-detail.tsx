import { useMemo, useState } from 'preact/hooks';
import { useLocation, useRoute } from 'preact-iso';
import { fetchStoreItem } from '../lib/api';
import { useFetch } from '../hooks/use-fetch';
import { useTitle } from '../hooks/use-title';
import { useSmartBack } from '../hooks/use-smart-back';
import { Loading } from '../components/loading';
import { CopyButton } from '../components/copy-button';
import { ListFilter } from '../components/list-filter';
import { formatApprovalTime, formatRelativeTime, looksLikeUlid, shortAgentName, storeItemTitle, valueAsRecord } from '../lib/format';
import { statusTone } from '../lib/store-view';
import { FactList, StatusPill } from '../components/page-chrome';
import { ArrowLeft } from 'lucide-preact';
import { StoresLayout } from './stores-index';
import { pageTitle } from '../lib/brand';
import type { StoreItemRef } from '../../stores';
import { InlineError } from '../components/error-banner';
import { Tabs } from '../components/tabs';

/** Nested fields step in by this much per level, matching the mock's tree. */
const INDENT_PX = 22;
/** Scalar children named in a collapsed group's summary line. */
const SUMMARY_CHILDREN = 4;
/** Linked items listed by title before the rest become a count. */
const LINKED_SHOWN = 3;

function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return value !== null && typeof value === 'object';
}

function entriesOf(value: Record<string, unknown> | unknown[]): Array<[string, unknown]> {
  return Array.isArray(value)
    ? value.map((entry, index) => [String(index), entry] as [string, unknown])
    : Object.entries(value);
}

function scalarText(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  return String(value);
}

/** "8 fields" / "6 items", plus whichever scalar children fit after it. */
function containerSummary(value: Record<string, unknown> | unknown[]): string {
  const entries = entriesOf(value);
  const head = Array.isArray(value)
    ? `${entries.length} item${entries.length === 1 ? '' : 's'}`
    : `${entries.length} field${entries.length === 1 ? '' : 's'}`;
  const preview: string[] = [];
  for (const [key, child] of entries) {
    if (preview.length >= SUMMARY_CHILDREN) break;
    if (isContainer(child)) continue;
    const text = scalarText(child);
    if (!text || text.length > 40) continue;
    preview.push(Array.isArray(value) ? text : `${key} ${text}`);
  }
  return preview.length > 0 ? `${head} · ${preview.join(', ')}` : head;
}

function textOf(value: unknown): string {
  if (!isContainer(value)) return scalarText(value);
  return entriesOf(value).map(([key, child]) => `${key} ${textOf(child)}`).join(' ');
}

function nodeMatches(key: string, value: unknown, needle: string): boolean {
  if (!needle) return true;
  return key.toLowerCase().includes(needle) || textOf(value).toLowerCase().includes(needle);
}

function Chevron(props: { open: boolean }) {
  return (
    <svg class="field-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={props.open ? 'm6 9 6 6 6-6' : 'm9 6 6 6-6 6'} />
    </svg>
  );
}

function FieldValue(props: { value: unknown; links: Map<string, { href: string; title: string }> }) {
  const { value, links } = props;
  if (value === null) return <code class="field-null">null</code>;
  if (typeof value === 'number' || typeof value === 'boolean') return <code class="field-num">{String(value)}</code>;
  const text = String(value);
  if (looksLikeUlid(text)) {
    const link = links.get(text);
    return link
      ? <><a class="field-id" href={link.href}>{text}</a> <span class="field-id-title">→ {link.title}</span></>
      : <code class="field-id">{text}</code>;
  }
  return <>{text}</>;
}

function FieldNode(props: {
  name: string;
  value: unknown;
  depth: number;
  needle: string;
  links: Map<string, { href: string; title: string }>;
}) {
  const { name, value, depth, needle, links } = props;
  const [open, setOpen] = useState(false);
  const indent = { paddingLeft: `${24 + depth * INDENT_PX}px` };

  if (!isContainer(value)) {
    return (
      <div class="field-row" style={indent}>
        <span class="field-key">{name}</span>
        <span class="field-value"><FieldValue value={value} links={links} /></span>
      </div>
    );
  }

  // A search hit deep in a collapsed group is invisible, so filtering opens
  // every group on the path to a match.
  const expanded = open || (needle !== '' && nodeMatches(name, value, needle));
  const children = entriesOf(value).filter(([key, child]) => !needle || nodeMatches(key, child, needle));
  return (
    <>
      <button type="button" class={`field-row field-group${expanded ? ' open' : ''}`} style={indent} aria-expanded={expanded} onClick={() => setOpen(!expanded)}>
        <span class="field-key"><Chevron open={expanded} />{name}</span>
        <span class="field-summary">{containerSummary(value)}</span>
      </button>
      {expanded && children.map(([key, child]) => (
        <FieldNode key={key} name={key} value={child} depth={depth + 1} needle={needle} links={links} />
      ))}
    </>
  );
}

/** One item's card: its status, where it links, and its fields as a tree or raw JSON. */
function StoreItemPanel(props: { storeName: string; itemId: string; project: string | undefined }) {
  const { storeName, itemId, project } = props;
  const [tab, setTab] = useState<'fields' | 'json'>('fields');
  const [query, setQuery] = useState('');

  const { data, error, loading } = useFetch(
    `store-item:${storeName}:${itemId}:${project ?? ''}`,
    () => fetchStoreItem(storeName, itemId, project)
  );

  const item = data?.item;
  const multiProject = data?.multiProject ?? false;
  useTitle(item ? pageTitle('Stores', storeName, storeItemTitle(item)) : pageTitle('Stores', storeName));

  const storeParams = new URLSearchParams();
  if (multiProject && data?.project) storeParams.set('project', data.project);
  else if (project) storeParams.set('project', project);
  const backParams = new URLSearchParams(storeParams);
  backParams.set('highlight', itemId);
  const backHref = `/stores/${encodeURIComponent(storeName)}?${backParams.toString()}`;
  const goBack = useSmartBack(backHref);

  const refHref = (ref: StoreItemRef): string =>
    `/stores/${encodeURIComponent(storeName)}/${encodeURIComponent(ref.id)}${storeParams.toString() ? `?${storeParams.toString()}` : ''}`;

  const links = useMemo(() => {
    const map = new Map<string, { href: string; title: string }>();
    for (const ref of [data?.parent, ...(data?.children ?? [])]) {
      if (ref) map.set(ref.id, { href: refHref(ref), title: ref.title });
    }
    return map;
  }, [data]);

  const fields = item ? Object.entries(valueAsRecord(item.data)) : [];
  const needle = query.trim().toLowerCase();
  const visibleFields = fields.filter(([key, value]) => nodeMatches(key, value, needle));

  return (
    <section class="ui-card store-card store-item-card" aria-label={item ? storeItemTitle(item) : itemId}>
      <header class="store-card-head">
        <a class="store-card-back is-always" href={backHref} onClick={goBack} aria-label={`Back to ${storeName}`} title={`Back to ${storeName}`}>
          <ArrowLeft aria-hidden="true" strokeWidth={1.8} />
        </a>
        <div class="store-card-title">
          <span class="store-card-crumb">{storeName}</span>
          <h2 class="store-item-title">{item ? storeItemTitle(item) : itemId}</h2>
        </div>
        {item && (
          <div class="store-card-actions">
            <CopyButton class="store-copy" text={item.id} label="item ID" variant="button">Copy ID</CopyButton>
            <CopyButton class="store-copy" text={JSON.stringify(item, null, 2)} label="item JSON" variant="button">Copy JSON</CopyButton>
          </div>
        )}
      </header>
      {error && <InlineError>Failed to load item: {error.message}</InlineError>}
      {loading && !item && <div class="store-card-body"><Loading label="Loading item…" /></div>}
      {item && data && (
        <>
          <div class="store-item-summary">
            <div class="store-item-chips">
              {item.status && <StatusPill tone={statusTone(item.status)}>{item.status}</StatusPill>}
              {item.type && <span class="store-chip">{item.type}</span>}
              {multiProject && <span class="store-chip is-mono">{data.project}</span>}
            </div>
            <p class="store-item-byline">
              {item.createdBy ? <>Written by {shortAgentName(item.createdBy)} on </> : <>Created </>}
              {formatApprovalTime(Date.parse(item.createdAt))}
              {' · last updated '}
              <span title={formatApprovalTime(Date.parse(item.updatedAt))}>{formatRelativeTime(Date.parse(item.updatedAt))}</span>
            </p>
            <FactList items={[
              { label: 'ID', value: item.id, mono: true },
              ...(data.parent ? [{
                label: 'Parent',
                value: <><a class="ui-link" href={refHref(data.parent)}>{data.parent.title}</a><span class="store-fact-sub">{[data.parent.type, data.parent.status, data.parent.id].filter(Boolean).join(' · ')}</span></>,
              }] : []),
              {
                label: 'Linked items',
                value: data.children.length === 0
                  ? <span class="muted">None</span>
                  : <>
                    {data.children.length} item{data.children.length === 1 ? '' : 's'} point{data.children.length === 1 ? 's' : ''} here
                    <span class="store-fact-sub">
                      {data.children.slice(0, LINKED_SHOWN).map((child, index) => (
                        <span key={child.id}>{index > 0 && ' · '}<a class="ui-link" href={refHref(child)}>{child.title}</a></span>
                      ))}
                      {data.children.length > LINKED_SHOWN && <span class="muted"> · {data.children.length - LINKED_SHOWN} more</span>}
                    </span>
                  </>,
              },
              ...(item.tags && item.tags.length > 0 ? [{
                label: 'Tags',
                value: <span class="store-chips">{item.tags.map((tag) => <span class="store-chip" key={tag}>{tag}</span>)}</span>,
              }] : []),
            ]} />
          </div>

          <Tabs
            listWrapClass="store-item-tabs"
            listClass="seg-switch"
            label="Store item views"
            value={tab}
            onChange={setTab}
            tabClass={() => 'seg-tab'}
            afterList={tab === 'fields' && fields.length > 0
              ? <ListFilter value={query} onInput={setQuery} placeholder="Find a field…" label="Find a field" />
              : undefined}
            tabs={[
              {
                id: 'fields' as typeof tab,
                label: <><span>Fields</span><span class="seg-count">{fields.length}</span></>,
                panelClass: 'store-tab-panel field-tree',
                panel: (
                  <>
                    {fields.length === 0 && <p class="stores-empty">No item data.</p>}
                    {fields.length > 0 && visibleFields.length === 0 && <p class="stores-empty">No field matches “{query}”.</p>}
                    {visibleFields.map(([key, value]) => (
                      <FieldNode key={key} name={key} value={value} depth={0} needle={needle} links={links} />
                    ))}
                  </>
                ),
              },
              {
                id: 'json' as typeof tab,
                label: <span>Raw JSON</span>,
                panelClass: 'store-tab-panel',
                panel: <pre class="raw-json"><code>{JSON.stringify(item, null, 2)}</code></pre>,
              },
            ]}
          />
        </>
      )}
    </section>
  );
}

export default function StoreItemDetail() {
  const { params } = useRoute();
  const location = useLocation();
  const storeName = decodeURIComponent(params.store ?? '');
  const itemId = decodeURIComponent(params.item ?? '');
  const project = location.query.project || undefined;
  return (
    <StoresLayout
      mode="item"
      selected={{ name: storeName, project }}
      detail={() => <StoreItemPanel storeName={storeName} itemId={itemId} project={project} />}
    />
  );
}
