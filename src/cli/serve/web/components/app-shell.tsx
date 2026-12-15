import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  CalendarDays,
  ChartNoAxesColumn,
  CircleCheck,
  Database,
  Ellipsis,
  House,
  Menu,
  MessageSquare,
  PanelLeft,
  Search,
  Settings,
} from 'lucide-preact';
import { openAgentPalette } from './agent-palette';
import { useGlobalApprovals } from '../hooks/use-global-approvals';
import { useMediaQuery } from '../hooks/use-media-query';
import { PHONE_QUERY } from '../hooks/use-is-phone';
import { useShellSessions } from '../hooks/use-shell-sessions';
import { displayAgentName, formatRowTime, isRunningStatus, runTone } from '../lib/format';
import { WORDMARK_SVG } from '../../brand';
import { isCloudMode } from '../lib/cloud';
import { IS_APPLE, goHint } from '../lib/shortcuts';
import { MachineSwitcher } from './cloud-gate';
import type { DesktopBrowserPaneState } from './debug-prompt-button';
import { closeSidePanel, isFixHref, isPanelHref, onCloseSidePanelRequest, onOpenInMainRequest, onSidePanelRequest, openInMain } from '../lib/side-panel';
import { onPaneToggle, paneAvailable, setPaneState, togglePane } from '../lib/pane';
import { PaneToggle } from './page-chrome';

/** Expanded (names + recent runs) is the default; the icon rail is the opt-in. */
const SIDEBAR_PREF_KEY = 'agentuse-sidebar-expanded';
/** Where a collapsed menu was remembered before v0.26. Read until the menu is next toggled. */
const OLD_SIDEBAR_PREF_KEY = 'agentuse-sidebar-collapsed';
const SIDEBAR_WIDTH_PREF_KEY = 'agentuse-sidebar-width';
export const DEFAULT_SIDEBAR_WIDTH = 224;
export const MIN_SIDEBAR_WIDTH = 180;
export const MAX_SIDEBAR_WIDTH = 360;

export type NavigationPage = 'home' | 'agents' | 'sessions' | 'results' | 'schedules' | 'stores' | 'approvals';

/** Nav order, and the ⌘1-⌘6 order. The Mac app binds the same list in its Go
 *  menu (apps/desktop/src/menus.ts); web registers the shortcuts itself only
 *  because there is no native menu there. Keep both lists in the same order. */
export const NAVIGATION_ORDER: readonly NavigationPage[] = [
  'home',
  'agents',
  'sessions',
  'schedules',
  'stores',
  'approvals',
];

export function navigationPageForShortcut(event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>): NavigationPage | undefined {
  if (event.altKey || event.shiftKey || !(event.metaKey || event.ctrlKey)) return undefined;
  const index = Number(event.key) - 1;
  return Number.isInteger(index) ? NAVIGATION_ORDER[index] : undefined;
}

export function navigationPageForPath(pathname: string): NavigationPage | undefined {
  if (pathname === '/') return 'home';
  if (pathname === '/agents' || pathname.startsWith('/agents/') || pathname.startsWith('/learnings/')) return 'agents';
  if (pathname === '/sessions' || pathname.startsWith('/sessions/')) return 'sessions';
  if (pathname === '/results') return 'results';
  if (pathname === '/schedules' || pathname.startsWith('/schedules/')) return 'schedules';
  if (pathname === '/stores' || pathname.startsWith('/stores/')) return 'stores';
  if (pathname === '/approvals' || pathname.startsWith('/approvals/')) return 'approvals';
  return undefined;
}

export function clampSidebarWidth(width: number): number {
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

type ShortcutKeys = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey'> & { shiftKey?: boolean };

export function isSidebarToggleShortcut(event: ShortcutKeys): boolean {
  return !event.altKey && !event.shiftKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'b';
}

export function isPaneToggleShortcut(event: ShortcutKeys): boolean {
  return !event.altKey && event.shiftKey === true && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'b';
}

/** Esc belongs to the menu or dialog on top, when there is one. */
function escapeIsTaken(event: KeyboardEvent): boolean {
  return event.defaultPrevented
    || document.querySelector('dialog[open], [role="dialog"], [role="menu"], [role="listbox"], [aria-haspopup][aria-expanded="true"]') !== null;
}

function readSidebarPreference(): boolean {
  try {
    const expanded = localStorage.getItem(SIDEBAR_PREF_KEY);
    return expanded === null ? localStorage.getItem(OLD_SIDEBAR_PREF_KEY) === 'true' : expanded === 'false';
  } catch {
    return false;
  }
}

function writeSidebarPreference(collapsed: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_PREF_KEY, String(!collapsed));
  } catch {
    // Restricted browser contexts may deny storage. The current window still works.
  }
}

function readSidebarWidth(): number {
  try {
    const stored = Number(localStorage.getItem(SIDEBAR_WIDTH_PREF_KEY));
    return Number.isFinite(stored) && stored > 0 ? clampSidebarWidth(stored) : DEFAULT_SIDEBAR_WIDTH;
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

function writeSidebarWidth(width: number): void {
  try {
    localStorage.setItem(SIDEBAR_WIDTH_PREF_KEY, String(clampSidebarWidth(width)));
  } catch {
    // Restricted browser contexts may deny storage. The current window still works.
  }
}

function NavIcon({ page }: { page: NavigationPage }) {
  if (page === 'home') return <House aria-hidden="true" strokeWidth={1.7} />;
  if (page === 'agents') return <Bot aria-hidden="true" strokeWidth={1.7} />;
  if (page === 'sessions') return <MessageSquare aria-hidden="true" strokeWidth={1.7} />;
  if (page === 'results') return <ChartNoAxesColumn aria-hidden="true" strokeWidth={1.7} />;
  if (page === 'schedules') return <CalendarDays aria-hidden="true" strokeWidth={1.7} />;
  if (page === 'stores') return <Database aria-hidden="true" strokeWidth={1.7} />;
  return <CircleCheck aria-hidden="true" strokeWidth={1.7} />;
}

/** Pages a phone reaches through More rather than its own tab. */
const MORE_PAGES = new Set<NavigationPage | undefined>(['results', 'schedules', 'stores']);

function sessionHref(session: { sessionId: string; project: string }): string {
  return `/sessions/${encodeURIComponent(session.sessionId)}?project=${encodeURIComponent(session.project)}`;
}

function navHref(page: NavigationPage): string {
  return page === 'home' ? '/' : `/${page}`;
}

export function AppShell({ children }: { children: ComponentChildren }) {
  const location = useLocation();
  const pathname = new URL(location.url, 'https://agentuse.local').pathname;
  const currentPage = navigationPageForPath(pathname);
  const isDesktop = typeof window !== 'undefined' && Boolean(window.agentuseDesktop);
  const isNarrow = useMediaQuery(PHONE_QUERY);
  // The Mac app keeps its toolbar and sidebar when the window or the browser
  // pane beside it makes the dashboard narrow; only browsers get the drawer.
  const isMobile = isNarrow && !isDesktop;
  const onRunPage = /^\/sessions\/[^/]+/.test(pathname);
  const isNarrowDesktop = isNarrow && isDesktop;
  const approvals = useGlobalApprovals();
  const pending = approvals.data?.buckets.pending.length ?? 0;
  // Capability-scoped deep links must not open operator-wide streams.
  const scoped = location.query.token !== undefined;
  const shellSessions = useShellSessions(!scoped && location.query.panel !== '1');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sidebarPreferenceCollapsed, setSidebarCollapsed] = useState(readSidebarPreference);
  const [narrowSidebarOpen, setNarrowSidebarOpen] = useState(false);
  const sidebarCollapsed = isNarrowDesktop ? !narrowSidebarOpen : sidebarPreferenceCollapsed;
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth);
  const [navigationState, setNavigationState] = useState({ canGoBack: false, canGoForward: false });
  const [browserPane, setBrowserPane] = useState<DesktopBrowserPaneState>({ available: false, visible: false });
  // A page shown inside the side panel (the Mac pane's tab, or the browser
  // drawer's frame) renders bare, and sends the pages it links to back here.
  const inPanel = location.query.panel === '1';
  // Closing the drawer only hides it, so what was typed in it is still there
  // when it opens again.
  const [sidePanel, setSidePanel] = useState<{ href: string; load: number } | null>(null);
  const [sidePanelOpen, setSidePanelOpen] = useState(false);
  const sidePanelFrame = useRef<HTMLIFrameElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  const toggleSidebar = () => {
    if (isNarrowDesktop) {
      setNarrowSidebarOpen((open) => !open);
      return;
    }
    setSidebarCollapsed((current) => {
      const next = !current;
      writeSidebarPreference(next);
      return next;
    });
  };

  useEffect(() => () => resizeCleanupRef.current?.(), []);

  useEffect(() => {
    if (isMobile) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // The Mac app owns ⌘B and ⌘1-⌘6 through its native menus; registering
      // them again in the page would double-fire.
      if (isDesktop) return;
      if (isSidebarToggleShortcut(event)) {
        event.preventDefault();
        toggleSidebar();
        return;
      }
      if (isPaneToggleShortcut(event)) {
        if (!paneAvailable()) return;
        event.preventDefault();
        togglePane();
        return;
      }
      const page = navigationPageForShortcut(event);
      if (!page) return;
      event.preventDefault();
      location.route(navHref(page));
    };
    const onNativeToggle = () => toggleSidebar();
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('agentuse:toggle-sidebar', onNativeToggle);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('agentuse:toggle-sidebar', onNativeToggle);
    };
  }, [isMobile, isDesktop, isNarrowDesktop]);

  useEffect(() => {
    if (drawerOpen) {
      requestAnimationFrame(() => {
        const main = document.querySelector<HTMLElement>('main');
        if (!main) return;
        if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
        main.focus({ preventScroll: true });
      });
    }
    setDrawerOpen(false);
  }, [location.url]);

  useEffect(() => {
    if (!drawerOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const drawer = drawerRef.current;
    const focusable = () => Array.from(drawer?.querySelectorAll<HTMLElement>('a[href], button:not(:disabled)') ?? []);
    drawer?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setDrawerOpen(false);
        menuButtonRef.current?.focus();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusable();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [drawerOpen]);

  useEffect(() => {
    if (!isDesktop || inPanel || !window.agentuseDesktop?.getNavigationState) return;
    let active = true;
    void window.agentuseDesktop.getNavigationState().then((state) => {
      if (active) setNavigationState(state);
    });
    const unsubscribe = window.agentuseDesktop.onNavigationStateChange?.((state) => setNavigationState(state));
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [isDesktop]);

  useEffect(() => {
    const desktop = window.agentuseDesktop;
    if (!isDesktop || inPanel || !desktop?.getBrowserPaneState) return;
    let active = true;
    void desktop.getBrowserPaneState().then((state) => {
      if (active) setBrowserPane(state);
    });
    const unsubscribe = desktop.onBrowserPaneStateChange?.((state) => setBrowserPane(state));
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [isDesktop]);

  useEffect(() => {
    if (inPanel) return;
    const unsubscribers = [
      onSidePanelRequest((href) => {
        const shown = sidePanelFrame.current?.contentWindow?.location;
        const alreadyShown = shown ? `${shown.pathname}${shown.search}` === href : false;
        setSidePanel((current) => (current && alreadyShown && !isFixHref(href) ? current : { href, load: (current?.load ?? 0) + 1 }));
        setSidePanelOpen(true);
      }),
      onOpenInMainRequest((href) => location.route(href)),
      window.agentuseDesktop?.onOpenInDashboard?.((href) => location.route(href)),
    ];
    return () => { for (const unsubscribe of unsubscribers) unsubscribe?.(); };
  }, [inPanel]);

  // The page header's pane toggle: the Mac app's browser pane, or the
  // reviser drawer in a browser.
  useEffect(() => {
    if (inPanel) return;
    if (isDesktop) {
      setPaneState({ available: browserPane.available, open: browserPane.visible });
    } else {
      setPaneState({ available: sidePanel !== null, open: sidePanelOpen });
    }
  }, [inPanel, isDesktop, browserPane.available, browserPane.visible, sidePanel, sidePanelOpen]);

  useEffect(() => {
    if (inPanel) return;
    return onPaneToggle(() => {
      if (isDesktop) {
        void window.agentuseDesktop?.toggleBrowserPane?.();
        return;
      }
      setSidePanelOpen((open) => !open);
    });
  }, [inPanel, isDesktop]);

  useEffect(() => {
    if (!sidePanelOpen) return;
    const hide = () => {
      setSidePanelOpen(false);
      window.focus();
    };
    // Read before the menu on top closes itself, so one Esc never closes both.
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !escapeIsTaken(event)) hide(); };
    window.addEventListener('keydown', onKey, true);
    const unsubscribe = onCloseSidePanelRequest(hide);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      unsubscribe();
    };
  }, [sidePanelOpen]);

  useEffect(() => {
    if (!inPanel || isDesktop) return;
    const onKey = (event: KeyboardEvent) => {
      // A run's own page uses Esc for Reject.
      if (event.key === 'Escape' && !onRunPage && !escapeIsTaken(event)) closeSidePanel();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [inPanel, isDesktop, onRunPage]);

  useEffect(() => {
    if (!inPanel) return;
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!anchor || anchor.target === '_blank' || anchor.hasAttribute('download')) return;
      const url = new URL(anchor.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      const href = `${url.pathname}${url.search}${url.hash}`;
      if (isPanelHref(href)) return;
      event.preventDefault();
      openInMain(href);
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [inPanel]);

  const closeDrawer = (restoreMenuFocus = false) => {
    setDrawerOpen(false);
    if (restoreMenuFocus) requestAnimationFrame(() => menuButtonRef.current?.focus());
  };

  const startSidebarResize = (event: PointerEvent) => {
    if (isMobile || sidebarCollapsed) return;
    event.preventDefault();
    resizeCleanupRef.current?.();
    let nextWidth = sidebarWidth;
    const onMove = (moveEvent: PointerEvent) => {
      nextWidth = clampSidebarWidth(moveEvent.clientX);
      setSidebarWidth(nextWidth);
    };
    const cleanup = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', finish);
      document.removeEventListener('pointercancel', finish);
      document.documentElement.classList.remove('is-resizing-sidebar');
      resizeCleanupRef.current = null;
    };
    const finish = () => {
      writeSidebarWidth(nextWidth);
      cleanup();
    };
    resizeCleanupRef.current = cleanup;
    document.documentElement.classList.add('is-resizing-sidebar');
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', finish);
    document.addEventListener('pointercancel', finish);
  };

  const resizeSidebarWithKeyboard = (event: KeyboardEvent) => {
    let nextWidth: number | undefined;
    if (event.key === 'ArrowLeft') nextWidth = sidebarWidth - 12;
    if (event.key === 'ArrowRight') nextWidth = sidebarWidth + 12;
    if (event.key === 'Home') nextWidth = MIN_SIDEBAR_WIDTH;
    if (event.key === 'End') nextWidth = MAX_SIDEBAR_WIDTH;
    if (nextWidth === undefined) return;
    event.preventDefault();
    const clamped = clampSidebarWidth(nextWidth);
    setSidebarWidth(clamped);
    writeSidebarWidth(clamped);
  };

  const resetSidebarWidth = () => {
    setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
    writeSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
  };

  const skipToContent = (event: Event) => {
    event.preventDefault();
    const main = document.querySelector('main');
    if (!main) return;
    if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
    (main as HTMLElement).focus();
  };

  const navItem = (page: NavigationPage, label: string) => {
    const active = currentPage === page;
    const badge = page === 'approvals' && pending > 0 ? pending : null;
    const running = page === 'sessions' ? shellSessions.running : 0;
    const shortcutIndex = NAVIGATION_ORDER.indexOf(page);
    const shortcut = shortcutIndex >= 0 ? `${IS_APPLE ? '⌘' : 'Ctrl+'}${shortcutIndex + 1}` : undefined;
    return (
      <a
        class={`sidebar-nav-item${active ? ' active' : ''}`}
        href={navHref(page)}
        aria-current={active ? 'page' : undefined}
        title={[label, [goHint(navHref(page)), shortcut].filter(Boolean).join(' · ')].filter(Boolean).join(' — ')}
        aria-keyshortcuts={shortcut ? `Meta+${shortcutIndex + 1} Control+${shortcutIndex + 1}` : undefined}
      >
        <NavIcon page={page} />
        <span class="sidebar-nav-label">{label}</span>
        {running > 0 && (
          <span class="sidebar-running-count" aria-label={`${running} running`}>
            <span class="sidebar-running-dot" aria-hidden="true" />{running}
          </span>
        )}
        {badge !== null && <span class="nav-badge" aria-label={`${badge} pending`}>{badge > 99 ? '99+' : badge}</span>}
      </a>
    );
  };

  const tabbarItem = (page: NavigationPage, label: string) => {
    const active = currentPage === page && !drawerOpen;
    const badge = page === 'approvals' && pending > 0 ? pending : null;
    const running = page === 'sessions' ? shellSessions.running : 0;
    return (
      <a class={`mobile-tabbar-item${active ? ' is-active' : ''}`} href={navHref(page)} aria-current={active ? 'page' : undefined}>
        <NavIcon page={page} />
        <span>{label}</span>
        {running > 0 && <span class="mobile-tabbar-dot" aria-label={`${running} running`} />}
        {badge !== null && <span class="mobile-tabbar-badge" aria-label={`${badge} pending`}>{badge > 99 ? '99+' : badge}</span>}
      </a>
    );
  };

  const recentSessions = sidebarCollapsed && !isMobile ? [] : shellSessions.recent;

  if (inPanel) {
    return <div class="app-shell app-panel" data-desktop={isDesktop ? 'true' : 'false'}><div class="app-route">{children}</div></div>;
  }

  return (
    <div
      class="app-shell"
      data-desktop={isDesktop ? 'true' : 'false'}
      data-tabbar={isMobile && !onRunPage ? 'on' : 'off'}
      data-sidebar-collapsed={sidebarCollapsed ? 'true' : 'false'}
      data-drawer-open={drawerOpen ? 'true' : 'false'}
      data-pane-open={sidePanelOpen ? 'true' : 'false'}
      data-native-pane-open={isDesktop && browserPane.visible ? 'true' : 'false'}
      style={{ '--app-sidebar-width': `${sidebarWidth}px` }}
    >
      <a class="skip-link" href="#" onClick={skipToContent}>Skip to content</a>
      <header class="topbar app-toolbar">
        {isDesktop ? (
          <>
            <button type="button" class="toolbar-button sidebar-toggle" aria-label={sidebarCollapsed ? 'Show sidebar' : 'Hide sidebar'} aria-keyshortcuts="Meta+B Control+B" aria-expanded={!sidebarCollapsed} title="Toggle sidebar (⌘B)" onClick={toggleSidebar}><PanelLeft aria-hidden="true" strokeWidth={1.7} /></button>
            <button type="button" class="toolbar-button" aria-label="Back" disabled={!navigationState.canGoBack} onClick={() => window.agentuseDesktop?.goBack?.()}><ArrowLeft aria-hidden="true" strokeWidth={1.7} /></button>
            <button type="button" class="toolbar-button" aria-label="Forward" disabled={!navigationState.canGoForward} onClick={() => window.agentuseDesktop?.goForward?.()}><ArrowRight aria-hidden="true" strokeWidth={1.7} /></button>
            <span class="toolbar-drag-region" aria-hidden="true" />
            <PaneToggle class="toolbar-button" />
          </>
        ) : (
          <>
            <button
              {...(isMobile ? {} : { ref: menuButtonRef })}
              type="button"
              class="toolbar-button mobile-menu-button"
              aria-label={drawerOpen ? 'Close navigation' : 'Open navigation'}
              aria-expanded={drawerOpen}
              aria-controls="app-sidebar"
              onClick={() => setDrawerOpen((open) => !open)}
            ><Menu aria-hidden="true" strokeWidth={1.7} /></button>
            <a class="mobile-brand" href="/" aria-label="AgentUse home"><span class="brand-wordmark" dangerouslySetInnerHTML={{ __html: WORDMARK_SVG }} /></a>
            {/* The sidebar's palette trigger is behind the drawer on mobile, so
                search gets its own button opposite the menu. */}
            <button
              type="button"
              class="toolbar-button mobile-search-button"
              aria-label="Search"
              aria-keyshortcuts="Meta+K Control+K"
              onClick={() => openAgentPalette()}
            ><Search aria-hidden="true" strokeWidth={1.7} /></button>
          </>
        )}
      </header>

      <button type="button" class={`sidebar-scrim${drawerOpen ? ' is-open' : ''}`} aria-label="Close navigation" onClick={() => closeDrawer(true)} />
      <aside
        ref={drawerRef}
        id="app-sidebar"
        class={`app-sidebar${drawerOpen ? ' is-open' : ''}`}
        aria-label="Primary navigation"
        tabIndex={-1}
        aria-hidden={isMobile && !drawerOpen ? 'true' : undefined}
        inert={isMobile && !drawerOpen}
      >
        <div class="sidebar-brand-row">
          <a class="rail-logo" href="/" aria-label="AgentUse home">
            <svg viewBox="0 0 314 300" aria-hidden="true"><path d="M0 299.555C41.3896 199.301 85.2221 99.9835 127.296 0C147.509 0.202774 167.723 0.204796 187.936 0.00202187L314 299.479C284.2 299.447 254.4 299.591 224.601 299.91C206.723 253.57 186.542 207.815 167.427 161.938L158.97 141.769L92.9159 299.615C61.9992 300.412 30.9265 299.756 0 299.555Z" /></svg>
          </a>
          <a class="sidebar-brand" href="/" aria-label="AgentUse home">
            <span class="brand-wordmark" dangerouslySetInnerHTML={{ __html: WORDMARK_SVG }} />
          </a>
          {!isDesktop && !isMobile && (
            <button
              type="button"
              class="toolbar-button sidebar-inline-toggle"
              aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              aria-keyshortcuts="Meta+B Control+B"
              aria-expanded={!sidebarCollapsed}
              title={`${sidebarCollapsed ? 'Expand' : 'Collapse'} sidebar (${IS_APPLE ? '⌘' : 'Ctrl+'}B)`}
              onClick={toggleSidebar}
            ><PanelLeft aria-hidden="true" strokeWidth={1.7} /></button>
          )}
        </div>
        {isCloudMode() && <MachineSwitcher />}
        <nav class="sidebar-nav" aria-label="AgentUse">
          {navItem('home', 'Home')}
          {navItem('agents', 'Agents')}
          {navItem('sessions', 'Sessions')}
          {navItem('results', 'Results')}
          <span class="sidebar-divider" aria-hidden="true" />
          {navItem('schedules', 'Schedules')}
          {navItem('stores', 'Stores')}
          {navItem('approvals', 'Approvals')}
        </nav>
        {recentSessions.length > 0 && (
          <nav class="sidebar-recent" aria-label="Recent sessions">
            <p class="sidebar-section-label">Recent</p>
            {recentSessions.map((session) => (
              <a
                key={`${session.project}:${session.sessionId}`}
                class={`sidebar-recent-item${pathname === `/sessions/${session.sessionId}` ? ' active' : ''}`}
                href={sessionHref(session)}
                title={`${displayAgentName(session.agent.name, session.agent.filePath, session.agent.id)} · ${session.status}`}
              >
                <span class={`sidebar-recent-dot tone-${runTone(session.status)}`} aria-hidden="true" />
                <span class="sidebar-recent-name">{displayAgentName(session.agent.name, session.agent.filePath, session.agent.id)}</span>
                <span class="sidebar-recent-time">{isRunningStatus(session.status) ? 'now' : formatRowTime(session.updatedAt)}</span>
              </a>
            ))}
          </nav>
        )}
        <div class="sidebar-footer">
          <button type="button" class="palette-trigger sidebar-palette-trigger" aria-label="Search" title={`Search (${IS_APPLE ? '⌘' : 'Ctrl+'}K)`} onClick={() => openAgentPalette()}>
            <Search aria-hidden="true" strokeWidth={1.7} /><span class="palette-trigger-label">Search</span><kbd class="palette-trigger-kbd">{IS_APPLE ? '⌘' : 'Ctrl'}K</kbd>
          </button>
          <span class="sidebar-divider" aria-hidden="true" />
          <a class={`sidebar-nav-item${pathname === '/settings' ? ' active' : ''}`} href="/settings" title="Settings" aria-current={pathname === '/settings' ? 'page' : undefined}>
            <Settings aria-hidden="true" strokeWidth={1.7} /><span class="sidebar-nav-label">Settings</span>
          </a>
        </div>
        <button
          type="button"
          class="sidebar-resize-handle"
          role="separator"
          aria-label="Resize sidebar"
          aria-controls="app-sidebar"
          aria-orientation="vertical"
          aria-valuemin={MIN_SIDEBAR_WIDTH}
          aria-valuemax={MAX_SIDEBAR_WIDTH}
          aria-valuenow={sidebarWidth}
          title="Drag to resize · double-click to reset"
          onPointerDown={startSidebarResize}
          onKeyDown={resizeSidebarWithKeyboard}
          onDblClick={resetSidebarWidth}
        />
      </aside>

      <div class="app-route">{children}</div>

      {isMobile && !onRunPage && (
        <nav class="mobile-tabbar" aria-label="AgentUse">
          {tabbarItem('home', 'Home')}
          {tabbarItem('sessions', 'Sessions')}
          {tabbarItem('agents', 'Agents')}
          {tabbarItem('approvals', 'Approvals')}
          <button
            ref={menuButtonRef}
            type="button"
            class={`mobile-tabbar-item${drawerOpen || MORE_PAGES.has(currentPage) || pathname === '/settings' ? ' is-active' : ''}`}
            aria-label={drawerOpen ? 'Close navigation' : 'More'}
            aria-expanded={drawerOpen}
            aria-controls="app-sidebar"
            onClick={() => setDrawerOpen((open) => !open)}
          ><Ellipsis aria-hidden="true" strokeWidth={1.7} /><span>More</span></button>
        </nav>
      )}

      {sidePanel && (
        <aside class="side-panel" aria-label="Side pane" hidden={!sidePanelOpen}>
          <div class="side-panel-head">
            <span class="side-panel-tab is-active"><span class="side-panel-tab-dot" aria-hidden="true" />Revise</span>
            <button type="button" class="toolbar-button" aria-label="Close reviser" title="Close (Esc)" onClick={() => setSidePanelOpen(false)}>×</button>
          </div>
          <iframe key={sidePanel.load} ref={sidePanelFrame} class="side-panel-frame" src={sidePanel.href} title="Reviser" />
        </aside>
      )}
    </div>
  );
}
