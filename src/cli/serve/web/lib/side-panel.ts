/**
 * The side panel is where the reviser lives: one dashboard page, shown beside
 * whatever the person was looking at. In the Mac app it is a signed-in tab in
 * the side pane; in a browser it is a drawer over the right edge. Either way
 * the page inside is the same URL, marked with `panel=1` so it renders
 * without the app's sidebar and toolbar.
 */

export const PANEL_QUERY = 'panel';
const OPEN_EVENT = 'agentuse:open-side-panel';
const MAIN_MESSAGE = 'agentuse:open-in-main';
const CLOSE_MESSAGE = 'agentuse:close-side-panel';

/** How long a press of Fix may take to open the reviser and start it. */
const FIX_REQUEST_MS = 60_000;

const fixRequestKey = (projectId: string, agentPath: string) => `agentuse:fix-request:${projectId}:${agentPath}`;

export function withPanelQuery(href: string): string {
  const url = new URL(href, 'https://agentuse.local');
  url.searchParams.set(PANEL_QUERY, '1');
  return `${url.pathname}${url.search}${url.hash}`;
}

/** True for a dashboard address that is meant to render inside the panel. */
export function isPanelHref(href: string): boolean {
  try {
    return new URL(href, 'https://agentuse.local').searchParams.get(PANEL_QUERY) === '1';
  } catch {
    return false;
  }
}

/** A pane tab or drawer shows little of its title, so it leads with what the reviser is doing and to which agent. */
export function panelTitle(action: string, agentName: string): string {
  return `${action} ${agentName}`;
}

export function isPanelView(): boolean {
  return typeof window !== 'undefined' && isPanelHref(window.location.href);
}

/** What the reviser should start from: an agent, and optionally the run that shows the problem. */
export interface ReviseRequest {
  projectId: string;
  /** Project-relative agent path. */
  agentPath: string;
  agentName?: string | undefined;
  originSessionId?: string | undefined;
  /** Start straight away with the fix instruction instead of asking what to change. */
  fix?: boolean | undefined;
  /** Why it broke, for a fix with no run to read (a schedule that paused itself). */
  reason?: string | undefined;
}

export function revisePanelHref(request: ReviseRequest): string {
  const query = new URLSearchParams({ project: request.projectId, agent: request.agentPath });
  if (request.agentName) query.set('name', request.agentName);
  if (request.originSessionId) query.set('origin', request.originSessionId);
  if (request.fix) query.set('fix', '1');
  if (request.reason) query.set('reason', request.reason);
  query.set(PANEL_QUERY, '1');
  return `/revise?${query.toString()}`;
}

/** A fix starts the reviser by itself, so it always opens fresh. */
export function isFixHref(href: string): boolean {
  return new URL(href, 'https://agentuse.local').searchParams.get('fix') === '1';
}

export function openSidePanel(href: string): void {
  const target = withPanelQuery(href);
  const desktop = window.agentuseDesktop;
  if (desktop?.openPanel && !isPanelView()) {
    void desktop.openPanel(target);
    return;
  }
  if (isPanelView()) {
    window.location.assign(target);
    return;
  }
  window.dispatchEvent(new CustomEvent<string>(OPEN_EVENT, { detail: target }));
}

/** A click handler for a link into the reviser: a plain click opens it in the panel, a modified click keeps the browser's own behaviour. */
export function openInPanelOnClick(href: string): (event: MouseEvent) => void {
  return (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    // The router routes every same-origin link click it sees, handled or not.
    event.stopPropagation();
    openSidePanel(href);
  };
}

/**
 * Starting the reviser spends money, so the address alone must never do it: a
 * link someone else sent could carry `fix=1` and their own words. The Fix
 * button leaves this note for the reviser's page, which uses it once.
 */
function noteFixRequest(request: ReviseRequest): void {
  try {
    localStorage.setItem(fixRequestKey(request.projectId, request.agentPath), String(Date.now()));
  } catch { /* without storage the reviser shows its form filled in instead */ }
}

/** True once, when the Fix button opened this page just now. */
export function takeFixRequest(projectId: string, agentPath: string, now = Date.now()): boolean {
  try {
    const key = fixRequestKey(projectId, agentPath);
    const at = Number(localStorage.getItem(key));
    localStorage.removeItem(key);
    return at > 0 && now - at < FIX_REQUEST_MS;
  } catch {
    return false;
  }
}

export function openRevisePanel(request: ReviseRequest): void {
  if (request.fix) noteFixRequest(request);
  openSidePanel(revisePanelHref(request));
}

/** Listens for panel requests in the main window. Returns the unsubscribe. */
export function onSidePanelRequest(listener: (href: string) => void): () => void {
  const handler = (event: Event) => listener((event as CustomEvent<string>).detail);
  window.addEventListener(OPEN_EVENT, handler);
  return () => window.removeEventListener(OPEN_EVENT, handler);
}

/**
 * From inside the panel: show a dashboard page in the main window, so the
 * panel keeps the change the person is working on.
 */
export function openInMain(href: string): void {
  const desktop = window.agentuseDesktop;
  if (desktop?.openInDashboard) {
    void desktop.openInDashboard(href);
    return;
  }
  if (window.parent !== window) {
    window.parent.postMessage({ type: MAIN_MESSAGE, href }, window.location.origin);
    return;
  }
  window.location.assign(href);
}

/** From inside the browser drawer: close it. */
export function closeSidePanel(): void {
  if (window.parent !== window) window.parent.postMessage({ type: CLOSE_MESSAGE }, window.location.origin);
}

export function onCloseSidePanelRequest(listener: () => void): () => void {
  const handler = (event: MessageEvent) => {
    if (event.origin === window.location.origin && (event.data as { type?: unknown } | null)?.type === CLOSE_MESSAGE) listener();
  };
  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}

/** Main window side of openInMain for the browser drawer. Returns the unsubscribe. */
export function onOpenInMainRequest(listener: (href: string) => void): () => void {
  const handler = (event: MessageEvent) => {
    if (event.origin !== window.location.origin) return;
    const data = event.data as { type?: unknown; href?: unknown } | null;
    if (data?.type !== MAIN_MESSAGE || typeof data.href !== 'string' || !data.href.startsWith('/')) return;
    listener(data.href);
  };
  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}
