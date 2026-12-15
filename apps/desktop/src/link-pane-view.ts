import { clipboard, dialog, ipcMain, Menu, nativeTheme, session, systemPreferences, WebContentsView, type BaseWindow, type ContextMenuParams, type IpcMainEvent, type MenuItemConstructorOptions, type Session, type WebContents, type WebPreferences } from "electron";
import { join } from "node:path";
import { spawn as spawnPty, type IPty } from "node-pty";
import {
  addressToUrl,
  browserUserAgent,
  clampLinkPaneWidth,
  defaultLinkPaneWidth,
  easeOutCubic,
  isLinkPaneUrl,
  isPanelPath,
  linkPaneLayout,
  parseLinkPaneCommand,
  reusableLinkTab,
  runOfPaneScope,
  SHARED_PANE_SCOPE,
  SLIDE_FRAME_MS,
  slideProgress,
  tabsToCleanUp,
  isTypingKey,
  LINK_PANE_PAGE_RADIUS,
  pageFailureReason,
  type LinkPaneCommand,
  type LinkPaneState,
  type LinkPaneTabKind,
  type PaneTabFacts,
  terminalTabTitle,
  windowChromeColor,
} from "./link-pane";

const LINK_PANE_PARTITION = "persist:agentuse-links";
const ALLOWED_PAGE_PERMISSIONS = new Set(["clipboard-sanitized-write", "fullscreen"]);
const SLIDE_IN_MS = 220;
const SLIDE_OUT_MS = 180;
/** How long a chat's program gets to stop before the chat opens in the person's terminal anyway. */
const PROGRAM_STOP_MS = 3_000;

/** Fills the blank page of a failed load with what went wrong and a way to try again. Values go in as text, never as HTML. */
function loadFailureScript(url: string, reason: string): string {
  return `(() => {
    const [url, reason] = ${JSON.stringify([url, reason])};
    document.body.style.cssText = "margin:0;min-height:100vh;display:grid;place-content:center;justify-items:center;gap:8px;padding:24px;box-sizing:border-box;text-align:center;font:13px/1.5 system-ui,sans-serif;color-scheme:light dark;color:CanvasText;background:Canvas";
    const line = (tag, text, style) => { const e = document.createElement(tag); e.textContent = text; e.style.cssText = "margin:0;max-width:360px;overflow-wrap:anywhere;" + style; return e; };
    const retry = line("button", "Try again", "margin-top:8px;padding:6px 14px;font:inherit");
    retry.onclick = () => location.replace(url);
    document.body.replaceChildren(line("h1", "This page didn't load", "font-size:15px"), line("p", reason, ""), line("p", url, "color:GrayText"), retry);
  })()`;
}
/** Whether the page's focus is in something a person types into. An iframe counts, since its field cannot be seen from here. */
const FOCUSED_FIELD_CHECK = `(() => { const e = document.activeElement; return Boolean(e && (e.isContentEditable || /^(INPUT|TEXTAREA|SELECT|IFRAME)$/.test(e.tagName))); })()`;

/** A coding agent chat in a pane tab: what to run, and how to hand the same chat to the person's own terminal. Its title is the agent's name. */
export interface TerminalTabSpec {
  /** One chat per key, so opening it again shows the same tab. */
  key: string;
  title: string;
  /** Shown where a web tab has its address. */
  detail: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  openOutside(): void;
  /** Called once the program ends. */
  onExit?(): void;
}

interface TerminalProcess {
  spec: TerminalTabSpec;
  /** What the program last set as its title, like Claude's chat topic. */
  title?: string;
  chat?: "working" | "done" | "needs-you";
  pty?: IPty;
  exited: boolean;
}

interface Tab {
  id: number;
  kind: LinkPaneTabKind;
  /** The tab set it belongs to: a run's, or the shared one. */
  scope: string;
  pinned: boolean;
  typed: boolean;
  /** The address a dashboard tab was opened for, so opening it again finds it after the page routes on. */
  openedFor?: string;
  view: WebContentsView;
  favicon?: string;
  /** False for a new tab until an address is entered, so its empty page stays hidden. */
  hasPage: boolean;
  terminal?: TerminalProcess;
}

let configuredSession: Session | undefined;

function linkPaneSession(electronUserAgent: string): Session {
  if (configuredSession) return configuredSession;
  const pages = session.fromPartition(LINK_PANE_PARTITION);
  pages.setUserAgent(browserUserAgent(electronUserAgent));
  pages.setPermissionRequestHandler((_contents, permission, callback) => callback(ALLOWED_PAGE_PERMISSIONS.has(permission)));
  pages.setPermissionCheckHandler((_contents, permission) => ALLOWED_PAGE_PERMISSIONS.has(permission));
  configuredSession = pages;
  return pages;
}

export interface LinkPaneOptions {
  window: BaseWindow;
  dashboard: WebContentsView;
  electronUserAgent: string;
  openExternal(url: string): void;
  /** The width the person last dragged the pane to, if any. */
  savedWidth: number | null;
  /** Called once a drag of the pane's edge ends, with the width to remember. */
  onWidthSaved(width: number): void;
  /** Extra headers for one request from a pane page, for example the dashboard's sign-in on a run's file. */
  requestHeaders(request: { url: string; method: string; resourceType: string }): Record<string, string> | undefined;
  /** Called when the pane opens, closes, or its tabs or focus change, so menus can follow. */
  onChange(): void;
  /** Whether an address is this app's dashboard. */
  isDashboardUrl(url: string): boolean;
  /** Shows a dashboard page in the main window. */
  openInDashboard(url: string): void;
  /** The dashboard's own preload, which a dashboard tab needs for the app bridge. */
  dashboardPreload: string;
}

/** A small browser docked to the right of the dashboard: tabs, history, an address field. */
export class LinkPane {
  private readonly chrome: WebContentsView;
  /** Every tab of every tab set; only the current set's show. */
  private readonly tabs: Tab[] = [];
  private scope = SHARED_PANE_SCOPE;
  private readonly activeByScope = new Map<string, number>();
  /** Tab sets that had the pane open when the person left them, so it opens again on return. */
  private readonly shownScopes = new Set<string>();
  private activeTabId: number | undefined;
  private nextTabId = 1;
  /** What the person chose by dragging; the shown width is this clamped to the window. */
  private preferredWidth: number | undefined;
  private visible = false;
  /** 0 is off the right edge, 1 is fully in; it moves between them while the pane slides. */
  private reveal = 0;
  private slide: { timer: ReturnType<typeof setInterval>; done?: () => void } | undefined;
  private chromeAttached = false;
  private attachedPage: WebContentsView | undefined;
  private readonly onCommand = (event: IpcMainEvent, value: unknown) => {
    if (event.sender !== this.chrome.webContents) return;
    const command = parseLinkPaneCommand(value);
    if (command) this.handle(command);
  };
  /* Only a terminal tab's own page reaches its process: the sender must be
     that tab, so the dashboard and web tabs cannot type into it. */
  private readonly onTerminalStart = (event: IpcMainEvent, cols: unknown, rows: unknown) => {
    const tab = this.terminalTabOf(event.sender);
    if (tab?.terminal && !tab.terminal.pty) this.startTerminal(tab, tab.terminal, gridSize(cols, 80), gridSize(rows, 24));
  };
  private readonly onTerminalInput = (event: IpcMainEvent, data: unknown) => {
    if (typeof data === "string") this.terminalTabOf(event.sender)?.terminal?.pty?.write(data);
  };
  private readonly onTerminalTitle = (event: IpcMainEvent, title: unknown) => {
    const terminal = this.terminalTabOf(event.sender)?.terminal;
    if (!terminal || typeof title !== "string") return;
    const cleaned = terminalTabTitle(title);
    if (cleaned === terminal.title) return;
    terminal.title = cleaned;
    this.pushState();
  };

  /** The paper behind the pane's card and title strip follows the system's light or dark look, as the pane's page does. */
  private readonly paintChrome = () => {
    if (!this.chrome.webContents.isDestroyed()) this.chrome.setBackgroundColor(windowChromeColor(nativeTheme.shouldUseDarkColors));
  };

  private readonly onTerminalResize = (event: IpcMainEvent, cols: unknown, rows: unknown) => {
    const terminal = this.terminalTabOf(event.sender)?.terminal;
    if (terminal?.pty && !terminal.exited) terminal.pty.resize(gridSize(cols, terminal.pty.cols), gridSize(rows, terminal.pty.rows));
  };

  constructor(private readonly options: LinkPaneOptions) {
    this.preferredWidth = options.savedWidth ?? undefined;
    this.chrome = new WebContentsView({
      webPreferences: {
        preload: join(__dirname, "link-pane-preload.cjs"),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
      },
    });
    this.paintChrome();
    nativeTheme.on("updated", this.paintChrome);
    this.chrome.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    this.chrome.webContents.on("will-navigate", (event) => event.preventDefault());
    this.chrome.webContents.on("will-attach-webview", (event) => event.preventDefault());
    this.chrome.webContents.on("did-finish-load", () => this.pushState());
    void this.chrome.webContents.loadFile(join(__dirname, "link-pane.html"));
    ipcMain.on("agentuse:link-pane:command", this.onCommand);
    ipcMain.on("agentuse:terminal:start", this.onTerminalStart);
    ipcMain.on("agentuse:terminal:input", this.onTerminalInput);
    ipcMain.on("agentuse:terminal:resize", this.onTerminalResize);
    ipcMain.on("agentuse:terminal:title", this.onTerminalTitle);
    ipcMain.on("agentuse:terminal:open-link", this.onTerminalLink);
    linkPaneSession(options.electronUserAgent).webRequest.onBeforeSendHeaders((details, callback) => {
      const extra = this.options.requestHeaders(details);
      callback({ requestHeaders: extra ? { ...details.requestHeaders, ...extra } : details.requestHeaders });
    });
    options.window.on("resize", () => this.layout());
    options.window.on("closed", () => this.dispose());
    this.layout();
  }

  get isVisible(): boolean {
    return this.visible;
  }

  get hasTabs(): boolean {
    return this.scopeTabs().length > 0;
  }

  /** Shows the tab set of the dashboard page now open: its run's, or the shared one. */
  setScope(scope: string): void {
    if (scope === this.scope) return;
    if (this.activeTabId !== undefined) this.activeByScope.set(this.scope, this.activeTabId);
    if (this.visible) this.shownScopes.add(this.scope);
    else this.shownScopes.delete(this.scope);
    this.scope = scope;
    const tabs = this.scopeTabs();
    const remembered = this.activeByScope.get(scope);
    this.activeTabId = tabs.some((tab) => tab.id === remembered) ? remembered : tabs.at(-1)?.id;
    this.jumpTo(this.shownScopes.has(scope) && tabs.some((tab) => tab.hasPage));
    this.pushState();
  }

  /** Runs left behind that still hold link tabs cleanup could close. */
  scopesToCheck(): string[] {
    const scopes = new Set(this.tabs.filter((tab) => tab.scope !== this.scope).map((tab) => tab.scope));
    return [...scopes].filter((scope) => runOfPaneScope(scope) && tabsToCleanUp(this.tabsOf(scope).map(paneTabFacts)).length > 0);
  }

  /** Closes the plain link tabs of a run the person has left and that has finished. */
  cleanUp(scope: string): void {
    if (scope === this.scope) return;
    const closing = new Set(tabsToCleanUp(this.tabsOf(scope).map(paneTabFacts)));
    for (const tab of this.tabs.filter((candidate) => closing.has(candidate.id))) this.discardTab(tab);
    if (this.tabsOf(scope).length === 0) {
      this.activeByScope.delete(scope);
      this.shownScopes.delete(scope);
    }
  }

  /** True for a signed-in dashboard tab's page, which may use the dashboard's app bridge. */
  ownsDashboardTab(contents: WebContents): boolean {
    return this.tabs.some((tab) => tab.kind === "dashboard" && tab.view.webContents.id === contents.id);
  }

  /** The pane tab that has keyboard focus, so menu shortcuts can act on it. */
  focusedTab(): WebContents | undefined {
    if (!this.visible) return undefined;
    return this.tabs.find((tab) => tab.view.webContents.isFocused())?.view.webContents;
  }

  /** Opens a link in the current tab set. Links share one tab, so Back walks
   *  them; a pinned tab or a page with typing is never replaced. With newTab
   *  (Cmd+click, Open Link in New Tab) it always gets a tab of its own. */
  open(url: string, options: { background?: boolean; newTab?: boolean } = {}): Tab | undefined {
    if (!isLinkPaneUrl(url)) return undefined;
    const tabs = this.scopeTabs();
    if (options.newTab) {
      // Asked for by name, so no later link replaces it.
      const tab = this.createTab();
      tab.pinned = true;
      this.load(tab, url);
      if (!options.background || this.activeTabId === undefined) this.activate(tab.id);
      this.show();
      return tab;
    }
    const existing = tabs.find((tab) => tab.kind === "web" && tab.view.webContents.getURL() === url);
    let tab: Tab;
    if (existing) {
      tab = existing;
      if (!options.background) this.activate(existing.id);
    } else {
      const blank = this.activeTab();
      const reusable = tabs.find((candidate) => candidate.id === reusableLinkTab(tabs));
      tab = !options.background && blank && !blank.hasPage ? blank : reusable ?? this.createTab();
      tab.pinned = false;
      this.load(tab, url);
      if (!options.background || this.activeTabId === undefined) this.activate(tab.id);
    }
    this.show();
    return tab;
  }

  /**
   * A signed-in dashboard page in its own tab. It runs in the dashboard's
   * session, not the web tabs' walled one, and only ever shows panel pages:
   * anything else it links to opens in the main window or as a web tab.
   */
  openDashboard(url: string): void {
    if (!this.options.isDashboardUrl(url) || !isPanelPath(url)) return;
    const existing = this.scopeTabs().find((tab) => tab.kind === "dashboard" && tab.openedFor === url);
    if (existing) this.activate(existing.id);
    else {
      const tab = this.createDashboardTab(url);
      this.load(tab, url);
      this.activate(tab.id);
    }
    this.show();
  }

  /** Shows the chat for this key in the current tab set, starting it if it is not open. */
  openTerminal(spec: TerminalTabSpec): void {
    const existing = this.scopeTabs().find((tab) => tab.terminal?.spec.key === spec.key && !tab.terminal.exited);
    if (existing) {
      this.activate(existing.id);
      this.show();
      return;
    }
    const view = pageView({
      preload: join(__dirname, "terminal-preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    });
    const tab: Tab = { id: this.nextTabId++, kind: "terminal", scope: this.scope, pinned: false, typed: false, view, hasPage: true, terminal: { spec, exited: false } };
    const contents = view.webContents;
    contents.setWindowOpenHandler(({ url }) => {
      this.openTerminalLink(url);
      return { action: "deny" };
    });
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("focus", () => this.options.onChange());
    contents.on("context-menu", () => Menu.buildFromTemplate([{ role: "copy" }, { role: "paste" }, { role: "selectAll" }]).popup({ window: this.options.window }));
    // Closing the tab stops the coding agent; the chat comes back when the run opens it again.
    contents.once("destroyed", () => tab.terminal?.pty?.kill());
    void contents.loadFile(join(__dirname, "terminal.html"));
    this.tabs.push(tab);
    this.activate(tab.id);
    this.show();
  }

  /** The coding agents of chats in the middle of a task, in every tab set, so quitting can ask first. */
  busyChats(): string[] {
    return this.tabs.flatMap((tab) => tab.terminal && !tab.terminal.exited && (tab.terminal.chat === "working" || tab.terminal.chat === "needs-you") ? [tab.terminal.spec.title] : []);
  }

  /** True while a program of this kind of key still runs in some tab. */
  hasLiveTerminal(matches: (key: string) => boolean): boolean {
    return this.tabs.some((tab) => tab.terminal && !tab.terminal.exited && matches(tab.terminal.spec.key));
  }

  /** Shows where a run's coding agent chat stands on its tab, in whichever tab set it is. */
  setTerminalChat(key: string, chat: "working" | "done" | "needs-you"): void {
    const terminal = this.tabs.find((tab) => tab.terminal?.spec.key === key && !tab.terminal.exited)?.terminal;
    if (!terminal || terminal.chat === chat) return;
    terminal.chat = chat;
    this.pushState();
  }

  /** A web address Cmd+clicked in a terminal opens in a pane tab, like a link on a page. */
  private openTerminalLink(url: string): void {
    if (isLinkPaneUrl(url)) this.open(url);
  }

  private readonly onTerminalLink = (event: IpcMainEvent, url: unknown) => {
    if (typeof url !== "string" || !this.terminalTabOf(event.sender)) return;
    this.openTerminalLink(url);
  };

  newTab(): void {
    const tab = this.createTab();
    this.activate(tab.id);
    this.show();
    this.focusAddress();
  }

  focusAddress(): void {
    if (!this.hasTabs) {
      this.newTab();
      return;
    }
    this.show();
    this.chrome.webContents.focus();
    this.chrome.webContents.send("agentuse:link-pane:focus-address");
  }

  closeActiveTab(): void {
    if (this.activeTabId !== undefined) this.closeTab(this.activeTabId);
  }

  toggle(): void {
    if (this.visible) this.hide();
    else if (this.hasTabs) this.show();
    else this.newTab();
  }

  show(): void {
    if (this.visible) return;
    this.visible = true;
    this.slideTo(1);
    this.options.onChange();
  }

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.options.dashboard.webContents.focus();
    this.slideTo(0, () => {
      for (const tab of this.scopeTabs().filter((candidate) => !candidate.hasPage)) this.discardTab(tab);
      if (!this.scopeTabs().some((tab) => tab.id === this.activeTabId)) this.activeTabId = this.scopeTabs().at(-1)?.id;
      this.pushState();
    });
    this.options.onChange();
  }

  layout(): void {
    if (this.options.window.isDestroyed()) return;
    const [width, height] = this.options.window.getContentSize();
    const paneWidth = clampLinkPaneWidth(this.preferredWidth ?? defaultLinkPaneWidth(width), width);
    const active = this.activeTab();
    const layout = linkPaneLayout({ width, height }, paneWidth, this.reveal, active?.kind !== "dashboard");
    this.options.dashboard.setBounds(layout.dashboard);
    const content = this.options.window.contentView;
    if (Boolean(layout.pane) !== this.chromeAttached) {
      if (layout.pane) content.addChildView(this.chrome);
      else content.removeChildView(this.chrome);
      this.chromeAttached = Boolean(layout.pane);
    }
    const page = layout.pane && active?.hasPage ? active.view : undefined;
    if (page !== this.attachedPage) {
      if (this.attachedPage) content.removeChildView(this.attachedPage);
      if (page) content.addChildView(page);
      this.attachedPage = page;
    }
    if (!layout.pane) return;
    this.chrome.setBounds(layout.pane.chrome);
    page?.setBounds(layout.pane.page);
  }

  /** Opens or closes the pane at once, for a switch between tab sets that should not animate. */
  private jumpTo(visible: boolean): void {
    if (this.slide) clearInterval(this.slide.timer);
    this.slide = undefined;
    if (!visible && this.visible) this.options.dashboard.webContents.focus();
    this.visible = visible;
    this.reveal = visible ? 1 : 0;
    this.layout();
    this.options.onChange();
  }

  /** Slides from wherever the pane is now, so a toggle mid-slide turns around smoothly. */
  private slideTo(target: 0 | 1, done?: () => void): void {
    if (this.slide) {
      clearInterval(this.slide.timer);
      this.slide = undefined;
    }
    const from = this.reveal;
    if (from === target || systemPreferences.getAnimationSettings().prefersReducedMotion) {
      this.reveal = target;
      this.layout();
      done?.();
      return;
    }
    const duration = (target === 1 ? SLIDE_IN_MS : SLIDE_OUT_MS) * Math.abs(target - from);
    const startedAt = Date.now();
    const step = () => {
      const progress = slideProgress(Date.now() - startedAt, duration);
      this.reveal = from + (target - from) * easeOutCubic(progress);
      this.layout();
      if (progress < 1) return;
      if (this.slide) clearInterval(this.slide.timer);
      this.slide = undefined;
      done?.();
    };
    this.slide = { timer: setInterval(step, SLIDE_FRAME_MS), done };
    step();
  }

  private load(tab: Tab, url: string): void {
    tab.hasPage = true;
    void tab.view.webContents.loadURL(url).catch(() => {});
    if (tab.id === this.activeTabId) this.layout();
  }

  private dispose(): void {
    if (this.slide) clearInterval(this.slide.timer);
    nativeTheme.removeListener("updated", this.paintChrome);
    ipcMain.removeListener("agentuse:link-pane:command", this.onCommand);
    ipcMain.removeListener("agentuse:terminal:start", this.onTerminalStart);
    ipcMain.removeListener("agentuse:terminal:input", this.onTerminalInput);
    ipcMain.removeListener("agentuse:terminal:resize", this.onTerminalResize);
    ipcMain.removeListener("agentuse:terminal:title", this.onTerminalTitle);
    ipcMain.removeListener("agentuse:terminal:open-link", this.onTerminalLink);
    for (const tab of this.tabs) tab.view.webContents.close();
    this.tabs.length = 0;
    if (!this.chrome.webContents.isDestroyed()) this.chrome.webContents.close();
  }

  /** Hands the chat to the person's own terminal app. Its program here stops first, so the chat is never open twice. */
  private async moveTerminalOutside(tab: Tab, terminal: TerminalProcess): Promise<void> {
    if (terminal.chat === "working" && !terminal.exited) {
      const { response } = await dialog.showMessageBox(this.options.window, {
        type: "warning",
        message: `${terminal.spec.title} is still working.`,
        detail: "Moving the chat to your terminal stops what it is doing now. The chat itself comes along.",
        buttons: ["Keep Working Here", "Move Anyway"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (response !== 1 || !this.tabs.includes(tab)) return;
    }
    const { pty } = terminal;
    const stopped = pty && !terminal.exited ? new Promise<void>((resolve) => { pty.onExit(() => resolve()); }) : undefined;
    this.closeTab(tab.id);
    if (stopped) await Promise.race([stopped, new Promise((resolve) => setTimeout(resolve, PROGRAM_STOP_MS))]);
    terminal.spec.openOutside();
  }

  private activeTab(): Tab | undefined {
    return this.scopeTabs().find((tab) => tab.id === this.activeTabId);
  }

  private scopeTabs(): Tab[] {
    return this.tabsOf(this.scope);
  }

  private tabsOf(scope: string): Tab[] {
    return this.tabs.filter((tab) => tab.scope === scope);
  }

  private terminalTabOf(sender: WebContents): Tab | undefined {
    return this.tabs.find((tab) => tab.kind === "terminal" && tab.view.webContents.id === sender.id);
  }

  private startTerminal(tab: Tab, terminal: TerminalProcess, cols: number, rows: number): void {
    const { spec } = terminal;
    const contents = tab.view.webContents;
    const send = (channel: string, value: unknown) => {
      if (!contents.isDestroyed()) contents.send(channel, value);
    };
    try {
      terminal.pty = spawnPty(spec.command, spec.args, { name: "xterm-256color", cols, rows, cwd: spec.cwd, env: spec.env });
    } catch (error) {
      terminal.exited = true;
      send("agentuse:terminal:output", `Could not start ${spec.command}: ${error instanceof Error ? error.message : String(error)}\r\n`);
      send("agentuse:terminal:exit", spec.title);
      this.pushState();
      return;
    }
    terminal.pty.onData((data) => send("agentuse:terminal:output", data));
    terminal.pty.onExit(() => {
      terminal.exited = true;
      delete terminal.chat;
      spec.onExit?.();
      send("agentuse:terminal:exit", spec.title);
      this.pushState();
    });
  }

  private createTab(): Tab {
    const view = pageView({
      session: linkPaneSession(this.options.electronUserAgent),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    });
    const tab: Tab = { id: this.nextTabId++, kind: "web", scope: this.scope, pinned: false, typed: false, view, hasPage: false };
    const contents = view.webContents;
    contents.setWindowOpenHandler(({ url, disposition }) => {
      if (isLinkPaneUrl(url)) this.open(url, disposition === "background-tab" ? { background: true, newTab: true } : {});
      else this.options.openExternal(url);
      return { action: "deny" };
    });
    const keepWebPagesInPane = (event: Electron.Event, url: string) => {
      if (isLinkPaneUrl(url)) return;
      event.preventDefault();
      this.options.openExternal(url);
    };
    contents.on("will-navigate", keepWebPagesInPane);
    contents.on("will-redirect", keepWebPagesInPane);
    contents.on("before-input-event", (_event, input) => {
      if (tab.typed || input.type !== "keyDown" || input.meta || input.control || !isTypingKey(input.key)) return;
      void contents.executeJavaScript(FOCUSED_FIELD_CHECK).then((typing: unknown) => {
        if (typing !== true || tab.typed) return;
        tab.typed = true;
        this.pushState();
      }).catch(() => {
        // The page navigated away mid-check; the next key press checks again.
      });
    });
    this.watchTab(tab);
    this.tabs.push(tab);
    return tab;
  }

  private createDashboardTab(url: string): Tab {
    const view = pageView({
      preload: this.options.dashboardPreload,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    });
    view.setBackgroundColor(windowChromeColor(nativeTheme.shouldUseDarkColors));
    const tab: Tab = { id: this.nextTabId++, kind: "dashboard", scope: this.scope, pinned: false, typed: false, openedFor: url, view, hasPage: false };
    const contents = view.webContents;
    /* What a panel page opens leaves the tab: dashboard pages go to the main
       window, web pages to a walled web tab. The tab itself stays on panel pages. */
    const route = (target: string, options: { background?: boolean } = {}) => {
      if (this.options.isDashboardUrl(target)) this.options.openInDashboard(target);
      else if (isLinkPaneUrl(target)) this.open(target, options);
      else this.options.openExternal(target);
    };
    contents.setWindowOpenHandler(({ url: target, disposition }) => {
      route(target, { background: disposition === "background-tab" });
      return { action: "deny" };
    });
    const stayOnPanelPages = (event: Electron.Event, target: string) => {
      if (this.options.isDashboardUrl(target) && isPanelPath(target)) return;
      event.preventDefault();
      route(target);
    };
    contents.on("will-navigate", stayOnPanelPages);
    contents.on("will-redirect", stayOnPanelPages);
    this.watchTab(tab);
    this.tabs.push(tab);
    return tab;
  }

  /** What every tab reports to the chrome, whichever kind it is. */
  private watchTab(tab: Tab): void {
    const contents = tab.view.webContents;
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("page-favicon-updated", (_event, favicons) => {
      tab.favicon = favicons.find(isLinkPaneUrl);
      this.pushState();
    });
    contents.on("did-navigate", () => {
      tab.favicon = undefined;
      this.pushState();
    });
    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      const reason = isMainFrame ? pageFailureReason(code, description) : undefined;
      if (!reason) return;
      void contents.executeJavaScript(loadFailureScript(url, reason)).catch(() => {
        // The tab closed or moved on to another page first.
      });
    });
    for (const event of ["page-title-updated", "did-navigate-in-page", "did-start-loading", "did-stop-loading", "did-fail-load"] as const) {
      contents.on(event as "did-start-loading", () => this.pushState());
    }
    contents.on("focus", () => this.options.onChange());
    contents.on("context-menu", (_event, params) => this.showContextMenu(contents, params));
  }

  private discardTab(tab: Tab): void {
    this.tabs.splice(this.tabs.indexOf(tab), 1);
    tab.view.webContents.close();
  }

  private activate(tabId: number): void {
    const next = this.scopeTabs().find((tab) => tab.id === tabId);
    if (!next) return;
    this.activeTabId = tabId;
    this.layout();
    if (next.hasPage) next.view.webContents.focus();
    this.pushState();
  }

  private closeTab(tabId: number): void {
    const index = this.scopeTabs().findIndex((tab) => tab.id === tabId);
    if (index === -1) return;
    const closed = this.scopeTabs()[index];
    this.tabs.splice(this.tabs.indexOf(closed), 1);
    const remaining = this.scopeTabs();
    if (!remaining.length) {
      this.activeTabId = undefined;
      this.hide();
      closed.view.webContents.close();
      this.pushState();
      return;
    }
    if (this.activeTabId !== tabId) {
      closed.view.webContents.close();
      this.pushState();
      return;
    }
    this.activeTabId = undefined;
    this.layout();
    closed.view.webContents.close();
    this.activate(remaining[Math.min(index, remaining.length - 1)].id);
  }

  private handle(command: LinkPaneCommand): void {
    const active = this.activeTab()?.view.webContents;
    switch (command.type) {
      case "activate":
        this.activate(command.tabId);
        break;
      case "close":
        this.closeTab(command.tabId);
        break;
      case "pin": {
        const tab = this.scopeTabs().find((candidate) => candidate.id === command.tabId);
        if (tab) {
          tab.pinned = !tab.pinned;
          this.pushState();
        }
        break;
      }
      case "newTab":
        this.newTab();
        break;
      case "navigate": {
        const url = addressToUrl(command.input);
        const tab = this.activeTab();
        if (!url || tab?.kind === "dashboard") break;
        // A page the person went to on purpose is theirs: no link replaces it.
        if (tab) {
          tab.pinned = true;
          this.load(tab, url);
          tab.view.webContents.focus();
        } else {
          const opened = this.open(url);
          if (opened) opened.pinned = true;
        }
        this.pushState();
        break;
      }
      case "back":
        if (active?.navigationHistory.canGoBack()) active.navigationHistory.goBack();
        break;
      case "forward":
        if (active?.navigationHistory.canGoForward()) active.navigationHistory.goForward();
        break;
      case "reload":
        active?.reload();
        break;
      case "stop":
        active?.stop();
        break;
      case "openExternal": {
        const terminal = this.activeTab()?.terminal;
        if (terminal) {
          void this.moveTerminalOutside(this.activeTab()!, terminal);
          break;
        }
        const url = active?.getURL();
        if (url && isLinkPaneUrl(url) && this.activeTab()?.kind !== "dashboard") this.options.openExternal(url);
        break;
      }
      case "hide":
        this.hide();
        break;
      case "resize": {
        const bounds = this.options.window.getContentBounds();
        this.preferredWidth = clampLinkPaneWidth(bounds.x + bounds.width - command.screenX, bounds.width);
        this.layout();
        break;
      }
      case "resizeEnd":
        if (this.preferredWidth !== undefined) this.options.onWidthSaved(this.preferredWidth);
        break;
    }
  }

  private state(): LinkPaneState {
    return {
      tabs: this.scopeTabs().map(({ id, kind, pinned, typed, view, favicon, terminal }) => {
        const contents = view.webContents;
        const url = terminal ? "" : contents.getURL();
        return {
          id,
          kind,
          pinned,
          typed,
          url,
          ...(terminal && { detail: terminal.spec.detail, exited: terminal.exited, agent: terminal.spec.title }),
          ...(terminal?.chat && { chat: terminal.chat }),
          title: terminal ? terminal.title || terminal.spec.title : contents.getTitle() || url || "New Tab",
          ...(favicon && { favicon }),
          loading: contents.isLoading(),
          canGoBack: contents.navigationHistory.canGoBack(),
          canGoForward: contents.navigationHistory.canGoForward(),
        };
      }),
      ...(this.activeTabId !== undefined && { activeTabId: this.activeTabId }),
    };
  }

  private pushState(): void {
    if (this.chrome.webContents.isDestroyed()) return;
    this.chrome.webContents.send("agentuse:link-pane:state", this.state());
    this.options.onChange();
  }

  private showContextMenu(contents: WebContents, params: ContextMenuParams): void {
    const items: MenuItemConstructorOptions[] = [];
    if (params.linkURL && isLinkPaneUrl(params.linkURL)) {
      const link = params.linkURL;
      items.push(
        { label: "Open Link in New Tab", click: () => this.open(link, { newTab: true }) },
        { label: "Open Link in Browser", click: () => this.options.openExternal(link) },
        { label: "Copy Link", click: () => clipboard.writeText(link) },
        { type: "separator" },
      );
    }
    if (params.isEditable) {
      items.push({ role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }, { type: "separator" });
    } else if (params.selectionText) {
      items.push({ role: "copy" }, { type: "separator" });
    }
    items.push(
      { label: "Back", enabled: contents.navigationHistory.canGoBack(), click: () => contents.navigationHistory.goBack() },
      { label: "Forward", enabled: contents.navigationHistory.canGoForward(), click: () => contents.navigationHistory.goForward() },
      { label: "Reload", click: () => contents.reload() },
      { type: "separator" },
      { label: "Open Page in Browser", click: () => this.options.openExternal(contents.getURL()) },
    );
    Menu.buildFromTemplate(items).popup({ window: this.options.window });
  }
}

/** A tab's page, its corners rounded to sit inside the pane's card. */
function pageView(webPreferences: WebPreferences): WebContentsView {
  const view = new WebContentsView({ webPreferences });
  view.setBorderRadius(LINK_PANE_PAGE_RADIUS);
  return view;
}

function gridSize(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value < 1000 ? value : fallback;
}

function paneTabFacts(tab: Tab): PaneTabFacts {
  return { id: tab.id, kind: tab.kind, pinned: tab.pinned, typed: tab.typed, ...(tab.terminal && { exited: tab.terminal.exited }) };
}
