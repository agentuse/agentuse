import { render } from 'preact';
import { App } from './app';
import { initPushNavigation } from './lib/push-nav';
import { initSystemThemeSync } from './hooks/use-theme';
import './styles/app.css';
import './styles/chrome.css';
import './styles/pages/home.css';
import './styles/pages/sessions.css';
import './styles/pages/session.css';
import './styles/pages/agents.css';
import './styles/pages/agent.css';
import './styles/pages/approvals.css';
import './styles/pages/schedules.css';
import './styles/pages/stores.css';
import './styles/pages/results.css';
import './styles/pages/settings.css';
import './styles/phone.css';
import './styles/system.css';

initPushNavigation();
initSystemThemeSync();

// Register the service worker eagerly (not only on push opt-in) so its
// cache-first asset handler makes repeat opens instant and offline-capable.
// register('/sw.js') is idempotent — the push flow reuses this registration.
if ('serviceWorker' in navigator) {
  addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

const root = document.getElementById('app');
if (root) {
  render(<App />, root);
}
