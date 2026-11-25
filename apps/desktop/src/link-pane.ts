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

export interface LinkPaneTabState {
  id: number;
  title: string;
  url: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface LinkPaneState {
  tabs: LinkPaneTabState[];
  activeTabId?: number;
}

export type LinkPaneCommand =
  | { type: "activate"; tabId: number }
  | { type: "close"; tabId: number }
  | { type: "newTab" }
  | { type: "navigate"; input: string }
  | { type: "back" }
  | { type: "forward" }
  | { type: "reload" }
  | { type: "stop" }
  | { type: "openExternal" }
  | { type: "hide" }
  | { type: "resize"; screenX: number };

/** Kept in step with the tab row and toolbar heights in link-pane.html. */
export const LINK_PANE_CHROME_HEIGHT = 77;
/** The strip left of the page that shows the divider and takes resize drags. */
export const LINK_PANE_GUTTER = 5;
export const MIN_LINK_PANE_WIDTH = 360;
export const MIN_DASHBOARD_WIDTH = 480;
const DEFAULT_LINK_PANE_SHARE = 0.45;

export function defaultLinkPaneWidth(windowWidth: number): number {
  return clampLinkPaneWidth(Math.round(windowWidth * DEFAULT_LINK_PANE_SHARE), windowWidth);
}

export function clampLinkPaneWidth(width: number, windowWidth: number): number {
  const widest = Math.max(MIN_LINK_PANE_WIDTH, windowWidth - MIN_DASHBOARD_WIDTH);
  return Math.round(Math.min(widest, Math.max(MIN_LINK_PANE_WIDTH, width)));
}

export function linkPaneLayout(content: { width: number; height: number }, paneWidth: number | undefined): LinkPaneLayout {
  if (paneWidth === undefined) {
    return { dashboard: { x: 0, y: 0, width: content.width, height: content.height } };
  }
  const width = clampLinkPaneWidth(paneWidth, content.width);
  const left = content.width - width;
  return {
    dashboard: { x: 0, y: 0, width: left, height: content.height },
    pane: {
      chrome: { x: left, y: 0, width, height: content.height },
      page: {
        x: left + LINK_PANE_GUTTER,
        y: LINK_PANE_CHROME_HEIGHT,
        width: width - LINK_PANE_GUTTER,
        height: Math.max(0, content.height - LINK_PANE_CHROME_HEIGHT),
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
      return Number.isInteger(command.tabId) ? { type: command.type, tabId: command.tabId as number } : undefined;
    case "navigate":
      return typeof command.input === "string" ? { type: command.type, input: command.input } : undefined;
    case "resize":
      return Number.isFinite(command.screenX) ? { type: command.type, screenX: command.screenX as number } : undefined;
    case "newTab":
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

/** A file a run produced, served by the dashboard; the only dashboard address the pane may open signed in. */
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
