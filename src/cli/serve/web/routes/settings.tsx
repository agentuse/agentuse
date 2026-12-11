import { useEffect, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { ThemeToggle } from '../components/theme-toggle';
import { useTitle } from '../hooks/use-title';
import { pageTitle, brandName } from '../lib/brand';
import { HOME_SECTIONS, useHomeSections } from '../hooks/use-home-sections';
import { usePushBell } from '../hooks/use-push';
import { debugSettingsEnabled, requestUpdatePreview } from '../lib/update-preview';
import { ProviderSettingsGroup } from '../components/provider-setup';
import { ProjectsSettingsGroup } from '../components/project-settings';
import { ConnectAppsSettingsGroup } from '../components/connect-apps-settings';
import { SettingsGroup as Group, SettingsRow as Row } from '../components/settings-layout';
import { BusyButton } from '../components/busy-button';
import { DeveloperSettings } from '../components/developer-settings';
import { PageHead, PageWell } from '../components/page-chrome';

/** Two per-category checkboxes when push can work here; otherwise a single
 *  explanation of what stands in the way (mirrors the push-bell dialogs). */
function BrowserNotificationsGroup() {
  const approvals = usePushBell('approvals');
  const sessions = usePushBell('sessions');
  const rows = [
    { label: 'Pending approvals', hint: 'A run is waiting on your decision.', bell: approvals },
    { label: 'Session completions', hint: 'A run finished, with its outcome.', bell: sessions },
  ];

  // Support-level states (unsupported / needs-install / denied) are properties
  // of the browser, not the category, so either bell speaks for both.
  const blockedHint =
    approvals.state === 'unsupported'
      ? 'Push notifications are not available in this browser.'
      : approvals.state === 'needs-install'
        ? `iOS only delivers notifications to web apps installed on the home screen. In Safari, tap Share → Add to Home Screen, open ${brandName()} from the new icon, then come back here.`
        : approvals.state === 'denied'
          ? `This site's notifications were blocked, so the browser won't ask again. Re-enable them in your browser's site settings (on iOS: Settings → Notifications → ${brandName()}), then reload this page.`
          : null;

  return (
    <Group title="Browser notifications">
      {blockedHint
        ? <p class="settings-group-hint">{blockedHint}</p>
        : (
          <>
            <p class="settings-group-hint">Alerts for this browser. Other browsers keep their own choices.</p>
            <div class="settings-checks">
              {rows.map((row) => (
                <label class="settings-check" key={row.label}>
                  <input
                    type="checkbox"
                    role="switch"
                    checked={row.bell.state === 'on'}
                    disabled={row.bell.state !== 'on' && row.bell.state !== 'off'}
                    onChange={row.bell.toggle}
                  />
                  <span class="settings-check-text">
                    <span>{row.label}</span>
                    <span class="settings-row-hint">{row.hint}</span>
                    {row.bell.error && <span class="settings-check-error" role="alert">{row.bell.error}</span>}
                  </span>
                </label>
              ))}
            </div>
          </>
        )}
    </Group>
  );
}

type SettingsTab = 'general' | 'apps' | 'projects' | 'providers' | 'plugins' | 'developer';

const SETTINGS_TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: 'general', label: 'General' },
  { id: 'apps', label: 'Connect apps' },
  { id: 'projects', label: 'Projects' },
  { id: 'providers', label: 'Providers' },
  { id: 'plugins', label: 'Plugins' },
  // Dev builds only: canned session pages and other QA tools. See lib/dev.ts
  // for why the flag is read inline.
  ...(typeof __AGENTUSE_WEB_DEV__ !== 'undefined' && __AGENTUSE_WEB_DEV__ ? [{ id: 'developer' as const, label: 'Developer' }] : []),
];

function settingsTabFromSearch(search: string): SettingsTab {
  const candidate = new URLSearchParams(search).get('tab');
  return SETTINGS_TABS.some((tab) => tab.id === candidate && tab.id !== 'general') ? candidate as SettingsTab : 'general';
}

export default function Settings() {
  useTitle(pageTitle('Dashboard preferences'));
  const showDebug = debugSettingsEnabled(location.search);
  const isDesktop = typeof window !== 'undefined' && Boolean(window.agentuseDesktop);
  const homeSections = useHomeSections();
  const [clearing, setClearing] = useState(false);
  const [activeTab, setActiveTab] = useState<SettingsTab>(() => settingsTabFromSearch(location.search));
  // A `?provider=` link (from the Plugins tab) opens Providers with that row expanded.
  const [providerParam, setProviderParam] = useState(() => new URLSearchParams(location.search).get('provider') ?? '');
  const routed = useLocation();

  // Back/forward, and in-app links routed by preact-iso, both change the query
  // without remounting this route, so the tab follows the URL either way.
  useEffect(() => {
    const sync = () => {
      setActiveTab(settingsTabFromSearch(location.search));
      setProviderParam(new URLSearchParams(location.search).get('provider') ?? '');
    };
    sync();
    addEventListener('popstate', sync);
    return () => removeEventListener('popstate', sync);
  }, [routed.url]);

  const selectTab = (tab: SettingsTab) => {
    setActiveTab(tab);
    const url = new URL(location.href);
    if (tab === 'general') url.searchParams.delete('tab');
    else url.searchParams.set('tab', tab);
    history.pushState(null, '', `${url.pathname}${url.search}${url.hash}`);
  };

  const moveTabFocus = (event: KeyboardEvent, index: number) => {
    let nextIndex: number | undefined;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (index + 1) % SETTINGS_TABS.length;
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') nextIndex = (index - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length;
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = SETTINGS_TABS.length - 1;
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = SETTINGS_TABS[nextIndex]!;
    selectTab(next.id);
    document.getElementById(`settings-tab-${next.id}`)?.focus();
  };

  // Purge the service worker's Cache Storage, then reload. The reliable recovery
  // path for an installed iOS PWA that keeps serving a stale build even across a
  // normal reload. Push subscriptions live on the SW registration (not in Cache
  // Storage), so notifications survive.
  const clearCacheAndReload = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) await reg.update();
      }
    } catch {
      // best-effort — reload regardless
    }
    location.reload();
  };

  const activeLabel = SETTINGS_TABS.find((tab) => tab.id === activeTab)?.label ?? 'General';

  return (
    <div class="settings-page">
      <PageHead title="Settings" subtitle={activeLabel} search={false} />
      <PageWell class="settings-well">
        <nav class="ui-card settings-nav" aria-label="Settings sections">
          <div class="settings-nav-list" role="tablist" aria-orientation="vertical" aria-label="Settings sections">
            {SETTINGS_TABS.map((tab, index) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`settings-tab-${tab.id}`}
                class="settings-nav-item"
                aria-controls={`settings-panel-${tab.id}`}
                aria-selected={activeTab === tab.id}
                tabIndex={activeTab === tab.id ? 0 : -1}
                onClick={() => selectTab(tab.id)}
                onKeyDown={(event) => moveTabFocus(event, index)}
              >{tab.label}</button>
            ))}
          </div>
        </nav>

        <div class="ui-card settings-panel" key={activeTab} id={`settings-panel-${activeTab}`} role="tabpanel" aria-labelledby={`settings-tab-${activeTab}`}>
          {(activeTab === 'providers' || activeTab === 'plugins') && <ProviderSettingsGroup
            key={activeTab}
            section={activeTab}
            {...(activeTab === 'providers' && providerParam ? { initialExpanded: providerParam } : {})}
          />}
          {activeTab === 'apps' && <ConnectAppsSettingsGroup />}
          {activeTab === 'projects' && <ProjectsSettingsGroup />}
          {typeof __AGENTUSE_WEB_DEV__ !== 'undefined' && __AGENTUSE_WEB_DEV__ && activeTab === 'developer' && <DeveloperSettings />}
          {activeTab === 'general' && (
            <>
              <Group title="Appearance">
                <Row label="Theme" hint="Light, dark, or follow the system.">
                  <ThemeToggle />
                </Row>
              </Group>

              {isDesktop && (
                <Group title="AgentUse for Mac">
                  <Row label="App settings" hint="Server, launch at login, shortcut, CLI, native notifications, and logs.">
                    <button type="button" class="settings-item" onClick={() => void window.agentuseDesktop?.openSettings()}>
                      Open Mac Settings…
                    </button>
                  </Row>
                </Group>
              )}

              <Group title="Home page">
                <p class="settings-group-hint">Sections shown on the home page.</p>
                <div class="settings-checks">
                  {HOME_SECTIONS.map((section) => (
                    <label class="settings-check" key={section.id}>
                      <input
                        type="checkbox"
                        role="switch"
                        checked={homeSections.isVisible(section.id)}
                        onChange={() => homeSections.toggle(section.id)}
                      />
                      <span class="settings-check-text"><span>{section.label}</span></span>
                    </label>
                  ))}
                </div>
              </Group>

              {!isDesktop && <BrowserNotificationsGroup />}

              <Group title="Troubleshooting">
                <Row label="Reload Dashboard" hint="Fetch and switch to the latest build.">
                  <button type="button" class="settings-item" onClick={() => location.reload()}>Reload</button>
                </Row>
                {!isDesktop && (
                  <Row label="Clear cached files & reload" hint="Use if the Dashboard keeps showing an older version.">
                    <BusyButton
                      busy={clearing}
                      class="settings-item"
                      label="Clear cached files"
                      busyLabel="Clearing…"
                      onClick={clearCacheAndReload}
                    />
                  </Row>
                )}
              </Group>

              {showDebug && (
                <Group title="Debug">
                  <Row label="Update notification" hint="Preview the update banner on Home without contacting npm or changing the update cache.">
                    <button type="button" class="settings-item" onClick={() => { requestUpdatePreview(); location.assign('/'); }}>Preview</button>
                  </Row>
                </Group>
              )}
            </>
          )}
        </div>
      </PageWell>
    </div>
  );
}
