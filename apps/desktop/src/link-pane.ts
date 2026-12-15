export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LinkPaneLayout {
  dashboard: Rect;
  pane?: { chrome: Rect; page: Rect };
}

/** `web` tabs browse the web walled off from the dashboard; a `dashboard` tab is a signed-in dashboard page, such as the reviser. */
export type LinkPaneTabKind = "web" | "dashboard" | "terminal";

export interface LinkPaneTabState {
  id: number;
  kind: LinkPaneTabKind;
  /** Pinned by a double-click: no link replaces it and leaving its run never closes it. */
  pinned: boolean;
  /** The person typed on the page, so nothing replaces or closes it on its own. */
  typed: boolean;
  title: string;
  url: string;
  /** A terminal tab's working folder, shown where a web tab has its address. */
  detail?: string;
  /** A terminal tab whose program has ended. */
  exited?: boolean;
  /** Where the Claude chat in a terminal tab stands, for the dot on its tab. */
  chat?: "working" | "done" | "needs-you";
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

/** Chromium's own words for a failed load are codes; the common ones get plain ones. */
const LOAD_FAILURE_REASONS: Record<number, string> = {
  [-102]: "The site refused to connect.",
  [-105]: "The site's address could not be found.",
  [-106]: "This Mac is not connected to the internet.",
  [-109]: "The site could not be reached.",
  [-118]: "The site took too long to answer.",
  [-137]: "The site's address could not be found.",
};

/** Why a page failed, or undefined for a load that was only cut short (a new address, or Stop). */
export function pageFailureReason(code: number, description: string): string | undefined {
  if (code === -3) return undefined;
  if (LOAD_FAILURE_REASONS[code]) return LOAD_FAILURE_REASONS[code];
  if (code <= -200 && code > -300) return "The site's security certificate is not valid.";
  return description ? `The page did not load (${description}).` : "The page did not load.";
}

export interface LinkPaneState {
  tabs: LinkPaneTabState[];
  activeTabId?: number;
}

export type LinkPaneCommand =
  | { type: "activate"; tabId: number }
  | { type: "close"; tabId: number }
  | { type: "pin"; tabId: number }
  | { type: "newTab" }
  | { type: "navigate"; input: string }
  | { type: "back" }
  | { type: "forward" }
  | { type: "reload" }
  | { type: "stop" }
  | { type: "openExternal" }
  | { type: "hide" }
  | { type: "resize"; screenX: number }
  | { type: "resizeEnd" };

/* The pane is a card on the window's paper, like the dashboard's page card:
   below the 40 px title strip, 12 px from the window's right and bottom edges,
   with a 1 px hairline round it. Kept in step with link-pane.html. */
/** The Mac title strip the pane leaves above its card, as the dashboard does. */
export const LINK_PANE_TITLE_STRIP = 40;
/** Paper between the card and the window's right and bottom edges. */
export const LINK_PANE_MARGIN = 12;
/** The strip left of the card that shows the grip and takes resize drags. */
export const LINK_PANE_GUTTER = 6;
const CARD_BORDER = 1;
const TAB_ROW_HEIGHT = 41;
const TOOLBAR_HEIGHT = 49;
/** Where a page starts: under the title strip, the card's top edge, the tab row and the toolbar. */
export const LINK_PANE_CHROME_HEIGHT = LINK_PANE_TITLE_STRIP + CARD_BORDER + TAB_ROW_HEIGHT + TOOLBAR_HEIGHT;
/** A dashboard tab has no toolbar: only the tab row sits above the page. */
export const LINK_PANE_TABS_ONLY_HEIGHT = LINK_PANE_TITLE_STRIP + CARD_BORDER + TAB_ROW_HEIGHT;
/** The card's corner radius inside its hairline, so a page's bottom corners follow the card's. */
export const LINK_PANE_PAGE_RADIUS = 13;
/** What sits between a page and the pane's edges, left of it and right of and below it. */
export const LINK_PANE_PAGE_INSET = { left: LINK_PANE_GUTTER + CARD_BORDER, right: LINK_PANE_MARGIN + CARD_BORDER, bottom: LINK_PANE_MARGIN + CARD_BORDER } as const;

/** The window's paper, the dashboard's --chrome, so its title strip and the pane's margins read as one surface. */
export function windowChromeColor(dark: boolean): string {
  return dark ? "#141412" : "#faf9f5";
}
export const MIN_LINK_PANE_WIDTH = 360;
export const MIN_DASHBOARD_WIDTH = 480;
/** Roughly two fifths of the window, so the dashboard keeps its full sidebar on a 1280 px window. */
const DEFAULT_LINK_PANE_SHARE = 0.42;
const DEFAULT_LINK_PANE_RANGE = { min: 400, max: 720 } as const;
/** Widest width a saved preference may hold; anything larger is a corrupt file, not a choice. */
const MAX_SAVED_LINK_PANE_WIDTH = 4000;

export function defaultLinkPaneWidth(windowWidth: number): number {
  const share = Math.round(windowWidth * DEFAULT_LINK_PANE_SHARE);
  return clampLinkPaneWidth(Math.min(DEFAULT_LINK_PANE_RANGE.max, Math.max(DEFAULT_LINK_PANE_RANGE.min, share)), windowWidth);
}

/** A width read back from preferences, or null when there is none worth keeping. */
export function normalizeSavedLinkPaneWidth(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < MIN_LINK_PANE_WIDTH || value > MAX_SAVED_LINK_PANE_WIDTH) return null;
  return Math.round(value);
}

export function easeOutCubic(progress: number): number {
  const t = Math.min(1, Math.max(0, progress));
  return 1 - (1 - t) ** 3;
}

export const SLIDE_FRAME_MS = 16;

/**
 * How far a slide has come, 0 to 1. The first frame is already one step in: at 0
 * an opening pane is not on screen yet, and a view that isn't can't take the keyboard.
 */
export function slideProgress(elapsedMs: number, durationMs: number): number {
  return Math.min(1, (elapsedMs + SLIDE_FRAME_MS) / durationMs);
}

export function clampLinkPaneWidth(width: number, windowWidth: number): number {
  const widest = Math.max(MIN_LINK_PANE_WIDTH, windowWidth - MIN_DASHBOARD_WIDTH);
  return Math.round(Math.min(widest, Math.max(MIN_LINK_PANE_WIDTH, width)));
}

/** reveal runs from 0 (pane off the right edge) to 1 (fully in); in between, the pane slides
 *  at its full width and the dashboard gives up only the part that shows. */
export function linkPaneLayout(content: { width: number; height: number }, paneWidth: number | undefined, reveal = 1, toolbar = true): LinkPaneLayout {
  const shownShare = Math.min(1, Math.max(0, reveal));
  if (paneWidth === undefined || shownShare === 0) {
    return { dashboard: { x: 0, y: 0, width: content.width, height: content.height } };
  }
  const width = clampLinkPaneWidth(paneWidth, content.width);
  const left = content.width - Math.round(width * shownShare);
  const pageTop = toolbar ? LINK_PANE_CHROME_HEIGHT : LINK_PANE_TABS_ONLY_HEIGHT;
  return {
    dashboard: { x: 0, y: 0, width: left, height: content.height },
    pane: {
      chrome: { x: left, y: 0, width, height: content.height },
      page: {
        x: left + LINK_PANE_PAGE_INSET.left,
        y: pageTop,
        width: Math.max(0, width - LINK_PANE_PAGE_INSET.left - LINK_PANE_PAGE_INSET.right),
        height: Math.max(0, content.height - pageTop - LINK_PANE_PAGE_INSET.bottom),
      },
    },
  };
}

export function isLinkPaneUrl(target: string): boolean {
  try {
    return ["https:", "http:"].includes(new URL(target).protocol);
  } catch {
    return false;
  }
}

const SEARCH_URL = "https://www.google.com/search?q=";

/** Turns what someone typed in the address field into a page to load. */
export function addressToUrl(input: string): string | undefined {
  const text = input.trim();
  if (!text) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return isLinkPaneUrl(text) ? text : undefined;
  const looksLikeHost = !/\s/.test(text) && (/^localhost(:\d+)?(\/|$)/i.test(text) || /^[^/]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(text) || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/|$)/.test(text));
  if (looksLikeHost) {
    const scheme = /^(localhost|127\.|\d{1,3}(\.\d{1,3}){3})/i.test(text) ? "http://" : "https://";
    return `${scheme}${text}`;
  }
  return `${SEARCH_URL}${encodeURIComponent(text)}`;
}

export function parseLinkPaneCommand(value: unknown): LinkPaneCommand | undefined {
  if (!value || typeof value !== "object") return undefined;
  const command = value as Record<string, unknown>;
  switch (command.type) {
    case "activate":
    case "close":
    case "pin":
      return Number.isInteger(command.tabId) ? { type: command.type, tabId: command.tabId as number } : undefined;
    case "navigate":
      return typeof command.input === "string" ? { type: command.type, input: command.input } : undefined;
    case "resize":
      return Number.isFinite(command.screenX) ? { type: command.type, screenX: command.screenX as number } : undefined;
    case "newTab":
    case "resizeEnd":
    case "back":
    case "forward":
    case "reload":
    case "stop":
    case "openExternal":
    case "hide":
      return { type: command.type };
    default:
      return undefined;
  }
}

/** A dashboard page meant for a pane tab: it renders without the app's sidebar (`?panel=1`). */
export function isPanelPath(target: string): boolean {
  try {
    return new URL(target).searchParams.get("panel") === "1";
  } catch {
    return false;
  }
}

/** A dashboard path the dashboard may ask the app to show: same-origin and absolute, never `//host`. */
export function isDashboardPath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\") && value.length < 4096;
}

/** A file a run produced, served by the dashboard; the only dashboard address a web tab may open signed in. */
export function isSessionArtifactPath(pathname: string): boolean {
  return /\/sessions\/[^/]+\/(tool-)?artifacts\/./.test(pathname);
}

/** Strips the Electron and app tokens so sites serve the pane what they serve Chrome. */
export function browserUserAgent(electronUserAgent: string): string {
  return electronUserAgent
    .split(" ")
    .filter((token) => !/^(Electron|agentuse|@agentuse\/desktop|AgentUse)\//i.test(token))
    .join(" ");
}

/** The tab set every page that is not a run shares; each run gets its own. */
export const SHARED_PANE_SCOPE = "shared";
const RUN_SCOPE_PREFIX = "run:";

/** Which set of pane tabs a dashboard address shows: its run's, or the shared one. */
export function paneScopeFor(dashboardAddress: string): string {
  try {
    const match = /^\/sessions\/([^/]+)\/?$/.exec(new URL(dashboardAddress).pathname);
    return match ? `${RUN_SCOPE_PREFIX}${decodeURIComponent(match[1])}` : SHARED_PANE_SCOPE;
  } catch {
    return SHARED_PANE_SCOPE;
  }
}

/** The run a tab set belongs to, or undefined for the shared set. */
export function runOfPaneScope(scope: string): string | undefined {
  return scope.startsWith(RUN_SCOPE_PREFIX) ? scope.slice(RUN_SCOPE_PREFIX.length) : undefined;
}

/** What the pane rules need to know about a tab. */
export interface PaneTabFacts {
  id: number;
  kind: LinkPaneTabKind;
  pinned: boolean;
  typed: boolean;
  /** A terminal whose program has ended. */
  exited?: boolean;
}

/** A web tab nobody pinned or typed in: links reuse it and cleanup may close it. */
function isLinkTab(tab: PaneTabFacts): boolean {
  return tab.kind === "web" && !tab.pinned && !tab.typed;
}

/** The tab a new link loads into, so links share one tab and Back still walks them.
 *  Undefined means open a new tab: every web tab is pinned or holds typing. */
export function reusableLinkTab(tabs: readonly PaneTabFacts[]): number | undefined {
  return tabs.filter(isLinkTab).at(-1)?.id;
}

/** The tabs to close once the person has left a finished run: plain link
 *  tabs, and a Claude tab whose Claude has stopped. Pinned tabs, pages with
 *  typing, signed-in dashboard tabs and a Claude still working stay. */
export function tabsToCleanUp(tabs: readonly PaneTabFacts[]): number[] {
  return tabs.filter((tab) => isLinkTab(tab) || (tab.kind === "terminal" && tab.exited === true)).map((tab) => tab.id);
}

/** A run that will not do more on its own, so its link tabs can go. */
export function isFinishedRunStatus(status: unknown): boolean {
  return status === "completed" || status === "error" || status === "expired" || status === "failed";
}

/** A key press that puts text on a page, as opposed to moving around it. */
export function isTypingKey(key: string): boolean {
  return [...key].length === 1 || key === "Backspace" || key === "Delete" || key === "Enter";
}

/** A title a terminal program set, made fit for a tab: one line, trimmed, at most 60 characters. */
export function terminalTabTitle(reported: string): string | undefined {
  const line = reported.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}
