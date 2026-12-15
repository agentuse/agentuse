/** The single keys of the dashboard that work without a modifier: "g" then a
 *  letter to go to a page, j and k to move down and up a list. Kept in one
 *  place so the key list people see and the keys that work cannot drift. */

export const IS_APPLE = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform);

export interface GoKey {
  key: string;
  label: string;
  href: string;
}

export const GO_KEYS: readonly GoKey[] = [
  { key: 'h', label: 'Home', href: '/' },
  { key: 'a', label: 'Agents', href: '/agents' },
  { key: 's', label: 'Sessions', href: '/sessions' },
  { key: 'r', label: 'Results', href: '/results' },
  { key: 'c', label: 'Schedules', href: '/schedules' },
  { key: 't', label: 'Stores', href: '/stores' },
  { key: 'p', label: 'Approvals', href: '/approvals' },
  { key: ',', label: 'Settings', href: '/settings' },
];

/** How long after "g" the second key still counts. */
export const GO_CHORD_MS = 1500;

export function goKeyFor(key: string): GoKey | undefined {
  const lower = key.toLowerCase();
  return GO_KEYS.find((entry) => entry.key === lower);
}

/** "G then A", for a tooltip beside a page's name. */
export function goHint(href: string): string | undefined {
  const entry = GO_KEYS.find((candidate) => candidate.href === href);
  return entry ? `G then ${entry.key.toUpperCase()}` : undefined;
}

/** The rows j and k step through, on the pages that have no list keys of
 *  their own. Each is the link a row opens with. */
export const LIST_ROW_SELECTOR = [
  'main a.pending-row',
  'main a.ui-row',
  'main a.attn-run',
  'main .attn-row-actions > a.attn-row-link:first-of-type',
  'main a.agents-row-id',
  'main a.sched-agent-name',
  'main a.results-row',
  'main a.store-row',
].join(', ');

/** Sessions and Approvals already step through their own lists with j and k. */
export function pageHasOwnListKeys(pathname: string): boolean {
  return pathname === '/sessions' || pathname.startsWith('/sessions/') || pathname === '/approvals';
}

export function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element || typeof element.tagName !== 'string') return false;
  return element.isContentEditable === true || /^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName);
}

/** The row to focus after a j (step 1) or k (step -1), given the row focused
 *  now (-1 for none): j from nowhere lands on the first row, k on the last. */
export function nextRowIndex(current: number, step: 1 | -1, count: number): number | undefined {
  if (count === 0) return undefined;
  if (current < 0) return step === 1 ? 0 : count - 1;
  const next = current + step;
  return next >= 0 && next < count ? next : undefined;
}
