import { ErrorBoundary, LocationProvider, Router, Route, lazy } from 'preact-iso';
import type { ComponentChildren } from 'preact';
import { useEffect } from 'preact/hooks';
import { AppShell } from './components/app-shell';
import { AgentPalette } from './components/agent-palette';
import { ApprovalToast } from './components/approval-toast';
import { CopyLinkToast } from './components/copy-link-toast';
import { Shortcuts } from './components/shortcuts';
import { CloudGate } from './components/cloud-gate';
import { isCloudMode } from './lib/cloud';
import { NavTracker } from './hooks/use-smart-back';
import { GlobalApprovalsProvider } from './hooks/use-global-approvals';
import { reloadOnChunkError } from './lib/lazy-route';
import {
  agentDraftRouteIdentity,
  agentRevisionRouteIdentity,
  agentRouteIdentity,
  changesetRouteIdentity,
  keyedRoute,
  learningsTidyRouteIdentity,
  sessionRouteIdentity,
  storeItemRouteIdentity,
  storeItemsRouteIdentity,
} from './lib/keyed-route';

const Home = lazy(reloadOnChunkError(() => import('./routes/home')));
const Agents = lazy(reloadOnChunkError(() => import('./routes/agents')));
const AgentDetail = lazy(reloadOnChunkError(() => import('./routes/agent-detail')));
const Schedules = lazy(reloadOnChunkError(() => import('./routes/schedules')));
const Results = lazy(reloadOnChunkError(() => import('./routes/results')));
const SessionsList = lazy(reloadOnChunkError(() => import('./routes/sessions-list')));
const SessionDetail = lazy(reloadOnChunkError(() => import('./routes/session-detail')));
const SessionContext = lazy(reloadOnChunkError(() => import('./routes/session-context')));
const ApprovalsList = lazy(reloadOnChunkError(() => import('./routes/approvals-list')));
const StoresIndex = lazy(reloadOnChunkError(() => import('./routes/stores-index')));
const StoreItems = lazy(reloadOnChunkError(() => import('./routes/store-items')));
const StoreItemDetail = lazy(reloadOnChunkError(() => import('./routes/store-item-detail')));
const Settings = lazy(reloadOnChunkError(() => import('./routes/settings')));
const LearningsTidy = lazy(reloadOnChunkError(() => import('./routes/learnings-tidy')));
const AgentDraft = lazy(reloadOnChunkError(() => import('./routes/agent-draft')));
const AgentRevision = lazy(reloadOnChunkError(() => import('./routes/agent-revision')));
const ChangesetReview = lazy(reloadOnChunkError(() => import('./routes/changeset-review')));
const ReviseStart = lazy(reloadOnChunkError(() => import('./routes/revise-start')));

// Pages addressed by an id remount when the id changes, so nothing from the
// page you left (an open dialog, a pending submit, a late response) can act
// on the one you opened.
const SessionDetailRoute = keyedRoute(SessionDetail, sessionRouteIdentity);
const SessionContextRoute = keyedRoute(SessionContext, sessionRouteIdentity);
const ChangesetReviewRoute = keyedRoute(ChangesetReview, changesetRouteIdentity);
const AgentDetailRoute = keyedRoute(AgentDetail, agentRouteIdentity);
const AgentDraftRoute = keyedRoute(AgentDraft, agentDraftRouteIdentity);
const AgentRevisionRoute = keyedRoute(AgentRevision, agentRevisionRouteIdentity);
const StoreItemsRoute = keyedRoute(StoreItems, storeItemsRouteIdentity);
const StoreItemDetailRoute = keyedRoute(StoreItemDetail, storeItemRouteIdentity);
const LearningsTidyRoute = keyedRoute(LearningsTidy, learningsTidyRouteIdentity);

// The shell's #boot spinner (static.ts) covers bundle download AND the first
// lazy route chunk: it lives outside #app so mounting the (route-less) app
// shell doesn't clear it. Remove it once the first route actually commits.
function dismissBootLoader() {
  document.getElementById('boot')?.remove();
}

// Drives the thin top progress bar (app.css html[data-route-loading]) while a
// lazy route chunk is in flight; preact-iso keeps the previous route on screen
// during the load, so this is the only cue that navigation is happening.
function setRouteLoading(on: boolean) {
  document.documentElement.toggleAttribute('data-route-loading', on);
}

function NotFound() {
  // The only non-lazy route: it commits synchronously, so neither Router
  // onLoadEnd (never suspended) nor onRouteChange (first commit) fires on a
  // direct load of an unmatched URL. Dismiss the boot loader here or the
  // shell overlay would sit above the 404 page forever.
  useEffect(() => {
    setRouteLoading(false);
    dismissBootLoader();
  }, []);
  return (
    <div class="page-home">
      <main>
        <h1>Not found</h1>
        <p class="empty">This page does not exist. Try <a href="/sessions">sessions</a> or <a href="/stores">stores</a>.</p>
      </main>
    </div>
  );
}

function AppRoutes() {
  return (
    <Router
      onLoadStart={() => setRouteLoading(true)}
      onLoadEnd={() => {
        setRouteLoading(false);
        dismissBootLoader();
      }}
      onRouteChange={() => {
        setRouteLoading(false);
        dismissBootLoader();
      }}
    >
      <Route path="/" component={Home} />
      {/* The old guided onboarding; agents now come from coding agents and assistants. */}
      <Route path="/onboarding" component={HomeRedirect} />
      <Route path="/agents" component={Agents} />
      {/* Query-addressed (?project=&job=): a draft has no agent path yet, and
          /agents/:project/:agent* would swallow the segment. */}
      <Route path="/agents/draft" component={AgentDraftRoute} />
      <Route path="/agents/revision" component={AgentRevisionRoute} />
      <Route path="/agents/:project" component={Agents} />
      <Route path="/agents/:project/:agent*" component={AgentDetailRoute} />
      {/* The multi-file successor to /agents/draft and /agents/revision. Both
          ids are opaque, so this one is addressed by path. */}
      <Route path="/projects/:projectId/changesets/:sessionId" component={ChangesetReviewRoute} />
      {/* The reviser's first screen, opened in the side panel (?panel=1). */}
      <Route path="/revise" component={ReviseStart} />
      <Route path="/results" component={Results} />
      <Route path="/schedules" component={Schedules} />
      <Route path="/sessions" component={SessionsList} />
      <Route path="/sessions/:sessionId" component={SessionDetailRoute} />
      {/* Diagnostic subpage: what was actually loaded into this run's context window. */}
      <Route path="/sessions/:sessionId/context" component={SessionContextRoute} />
      <Route path="/approvals" component={ApprovalsList} />
      <Route path="/stores" component={StoresIndex} />
      <Route path="/stores/:store" component={StoreItemsRoute} />
      <Route path="/stores/:store/:item" component={StoreItemDetailRoute} />
      <Route path="/settings" component={Settings} />
      {/* Query-addressed (?project=&path=&job=): an agent path has slashes
          of its own, which would be ambiguous under /agents/:project/:agent*. */}
      <Route path="/learnings/tidy" component={LearningsTidyRoute} />
      <Route default component={NotFound} />
    </Router>
  );
}

function HomeRedirect() {
  useEffect(() => { window.location.replace('/'); }, []);
  return null;
}

function RoutedApp() {
  return <AppShell><AppRoutes /></AppShell>;
}

/** On AgentUse Cloud nothing may reach a daemon until a computer is chosen; locally there is only one. */
function MaybeCloudGate(props: { children: ComponentChildren }) {
  return isCloudMode() ? <CloudGate>{props.children}</CloudGate> : <>{props.children}</>;
}

export function App() {
  return (
    <LocationProvider>
      <NavTracker />
      <ErrorBoundary>
        <MaybeCloudGate>
          <GlobalApprovalsProvider>
            <AgentPalette />
            <ApprovalToast />
            <CopyLinkToast />
            <Shortcuts />
            <RoutedApp />
          </GlobalApprovalsProvider>
        </MaybeCloudGate>
      </ErrorBoundary>
    </LocationProvider>
  );
}
