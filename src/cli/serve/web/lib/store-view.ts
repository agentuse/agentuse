import { STORE_STATUS_BUCKETS, storeStatusBucket, type StoreDisplay, type StoreStatusBucket } from '../../../../store/display';
import type { Tone } from '../components/page-chrome';

export type StoreViewChoice = 'auto' | StoreDisplay;

const VIEW_KEY_PREFIX = 'agentuse:store-view:';

function viewKey(project: string | undefined, store: string): string {
  return `${VIEW_KEY_PREFIX}${project ? `${project}/` : ''}${store}`;
}

/** Per-store display override, remembered in this browser. Auto follows the server's guess. */
export function readStoreView(project: string | undefined, store: string): StoreViewChoice {
  try {
    const raw = localStorage.getItem(viewKey(project, store));
    return raw === 'pipeline' || raw === 'table' ? raw : 'auto';
  } catch {
    return 'auto';
  }
}

export function writeStoreView(project: string | undefined, store: string, choice: StoreViewChoice): void {
  try {
    if (choice === 'auto') localStorage.removeItem(viewKey(project, store));
    else localStorage.setItem(viewKey(project, store), choice);
  } catch {
    // Private-mode browsers refuse storage; the view still works for this visit.
  }
}

const BUCKET_TONE: Record<StoreStatusBucket, Tone> = {
  blocked: 'failed',
  attention: 'waiting',
  done: 'done',
  active: 'running',
};

/** The status pill tone for a free-form store status, from its bucket. */
export function statusTone(status: string): Tone {
  return BUCKET_TONE[storeStatusBucket(status)];
}

export interface StatusSlice {
  status: string;
  count: number;
  bucket: StoreStatusBucket;
}

/** Statuses, largest first — the order both the bar text and the segments use. */
export function statusSlices(statusCounts: Record<string, number>): StatusSlice[] {
  return Object.entries(statusCounts)
    .filter(([, count]) => count > 0)
    .map(([status, count]) => ({ status, count, bucket: storeStatusBucket(status) }))
    .sort((a, b) => b.count - a.count || a.status.localeCompare(b.status));
}

export interface BarSegment {
  bucket: StoreStatusBucket;
  count: number;
  pct: number;
}

/** The stacked bar: one segment per tone bucket, painted finished → failed. */
export function statusBar(statusCounts: Record<string, number>): BarSegment[] {
  const totals = new Map<StoreStatusBucket, number>();
  let total = 0;
  for (const slice of statusSlices(statusCounts)) {
    totals.set(slice.bucket, (totals.get(slice.bucket) ?? 0) + slice.count);
    total += slice.count;
  }
  if (total === 0) return [];
  return STORE_STATUS_BUCKETS
    .map((bucket) => ({ bucket, count: totals.get(bucket) ?? 0, pct: ((totals.get(bucket) ?? 0) / total) * 100 }))
    .filter((segment) => segment.count > 0);
}

const FLOW_RANK: Record<StoreStatusBucket, number> = { active: 0, attention: 1, blocked: 2, done: 3 };

/** Pipeline columns in the order work moves: in flight, waiting, blocked, finished; busiest first within each. */
export function pipelineOrder(statusCounts: Record<string, number>): StatusSlice[] {
  return statusSlices(statusCounts)
    .sort((a, b) => FLOW_RANK[a.bucket] - FLOW_RANK[b.bucket] || b.count - a.count || a.status.localeCompare(b.status));
}

export interface StoreFlags {
  waiting: number;
  blocked: number;
  open: number;
}

/** How many items wait on a person, are blocked, or are still moving. */
export function storeFlags(statusCounts: Record<string, number>): StoreFlags {
  const flags: StoreFlags = { waiting: 0, blocked: 0, open: 0 };
  for (const slice of statusSlices(statusCounts)) {
    if (slice.bucket === 'attention') flags.waiting += slice.count;
    else if (slice.bucket === 'blocked') flags.blocked += slice.count;
    else if (slice.bucket === 'active') flags.open += slice.count;
  }
  return flags;
}

/** "seo_post · task · seo_discovery_run" — or two names and a count past three. */
export function typeSummary(types: string[]): string {
  if (types.length === 0) return '';
  if (types.length <= 3) return types.join(' · ');
  return `${types.slice(0, 2).join(' · ')} · ${types.length - 2} more`;
}
