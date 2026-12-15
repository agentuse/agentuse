import type { AgentSummary, ApprovalLogEntry, ApprovalPageInfo, ApprovalSummary, CodingAgentActivitySummary, RunChatSummary, SessionContextPayload, SessionSummary } from "../../types";
import type { CodingAgentId, CodingAgentStatus } from "../../../../onboarding/coding-agents";
import type { CodingAgentCliId } from "../../../../onboarding/coding-agent-cli";
import type { StoreBrowserRows, StoreBrowserSummary, StoreItemRef } from "../../stores";
import type { StoreItem } from "../../../../store/types";
import type { SerializedSchedule } from "../../../../scheduler";
import type { InstalledProviderPluginEntry, ProviderCatalogEntry } from "../../../../auth/provider-setup";
import type { ProviderReadinessResult, ProviderStatus } from "../../../../auth/provider-status";
import type { ProviderPluginRegistryEntry } from "../../../../plugin/provider-registry";
import type { PluginSourceInspection } from "../../../../plugin/provider-installer";
import type { AgentCreationProvider } from "../../../../agents/create";
import type { ReasoningLevel } from "../../../../model-compatibility";
import type { AgentRevisionRecord } from "../../../../agents/revision";
import type { AgentDraftRecord } from "../../../../agents/draft";
import type {
  ChangesetFile,
  ChangesetMode,
  ChangesetProposal,
  ChangesetRecord,
} from "../../../../agents/changeset-types";
import type { ChangesetSkippedFile } from "../../../../agents/changeset-apply";
import type { ProjectAgentSuggestion } from "../../../../agents/discover";
import type { CustomProviderApi, CustomProviderApiSelection } from "../../../../auth/custom-provider-models";
import type {
  ConsolidationChange as TidyChange,
  LearningChannel,
  LearningState,
  TidyRemaining,
} from "../../../../learning/types";
import type { AboutInfo } from "../../about";
import type { PushPrefs } from "../../push";

import { FIXTURE_SESSION_PREFIX } from './dev';
import { daemonUrl } from './cloud';

export type { SerializedSchedule };

export interface ApiError {
  status: number;
  code: string;
  message: string;
}

export class ApiRequestError extends Error implements ApiError {
  constructor(
    public status: number,
    public code: string,
    message: string,
    /** Extra fields the server attached to the error, e.g. a link to the blocking resource. */
    public details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** A fixture session (dev builds only) has no daemon-side data. Every call
 *  scoped to one answers 404 here, which each panel already reads as "nothing
 *  for this session", instead of reaching a daemon that never heard of it. */
function rejectFixtureRequest(path: string): void {
  if (typeof __AGENTUSE_WEB_DEV__ === 'undefined' || !__AGENTUSE_WEB_DEV__) return;
  if (!path.includes(`/${FIXTURE_SESSION_PREFIX}`)) return;
  throw new ApiRequestError(404, 'NOT_FOUND', 'Fixture sessions have no data on the daemon.');
}

async function getJson<T>(
  path: string,
  params: Record<string, string | undefined> = {},
  options: { signal?: AbortSignal } = {}
): Promise<T> {
  rejectFixtureRequest(path);
  const url = new URL(daemonUrl(path), location.origin);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  // A daemon restart can briefly break a background refresh. Retry reads
  // before surfacing a network error; writes must never be replayed here.
  const response = await fetchRead(url, options.signal);
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.success === false) {
    throw new ApiRequestError(
      response.status,
      payload?.error?.code ?? 'REQUEST_FAILED',
      payload?.error?.message ?? `Request failed with status ${response.status}`,
      payload?.error ?? {}
    );
  }
  return payload as T;
}

async function fetchRead(url: URL, signal?: AbortSignal): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await fetch(url, {
        headers: { Accept: 'application/json' },
        ...(signal && { signal }),
      });
    } catch (err) {
      // Browser fetch rejects with TypeError on a network failure. HTTP
      // responses and cancellation retain their normal error handling.
      if (!(err instanceof TypeError) || signal?.aborted || attempt >= 2) throw err;
      await waitForReadRetry(1_000 * (attempt + 1), signal);
    }
  }
}

function waitForReadRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function postJson<T>(path: string, body: Record<string, unknown>): Promise<T> {
  rejectFixtureRequest(path);
  const response = await fetch(daemonUrl(path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiRequestError(
      response.status,
      payload?.error?.code ?? 'REQUEST_FAILED',
      payload?.error?.message ?? `Request failed with status ${response.status}`,
      payload?.error ?? {}
    );
  }
  return payload as T;
}

async function deleteJson<T>(path: string): Promise<T> {
  rejectFixtureRequest(path);
  const response = await fetch(daemonUrl(path), { method: 'DELETE', headers: { Accept: 'application/json' } });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiRequestError(
      response.status,
      payload?.error?.code ?? 'REQUEST_FAILED',
      payload?.error?.message ?? `Request failed with status ${response.status}`,
      payload?.error ?? {}
    );
  }
  return payload as T;
}

export type WebUIPage = 'home' | 'agents' | 'schedules' | 'sessions' | 'approvals' | 'stores' | 'settings' | 'learnings' | 'other';

export function webUIPageForPath(pathname: string): WebUIPage {
  const head = pathname.split('/').filter(Boolean)[0];
  if (!head) return 'home';
  return head === 'agents' || head === 'schedules' || head === 'sessions' || head === 'approvals'
    || head === 'stores' || head === 'settings' || head === 'learnings'
    ? head
    : 'other';
}

/** Best-effort report to the daemon. On Cloud, nothing is sent until a computer is open. */
function sendTelemetry(body: Record<string, unknown>): void {
  let url: string;
  try {
    url = daemonUrl('/api/telemetry');
  } catch {
    return;
  }
  void fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive: true,
  }).catch(() => {});
}

/** Best-effort local reporting; the browser never contacts PostHog. */
export function reportWebUIPageView(page: WebUIPage): void {
  sendTelemetry({ event: 'page_viewed', page });
}

export type OnboardingTelemetryStep =
  | 'desktop_setup'
  | 'project_created'
  | 'sample_run_completed'
  | 'agent_prompt_copied'
  | 'agent_detected'
  | 'agent_opened';

export type OnboardingTelemetryPayload = {
  event: 'onboarding_started' | 'onboarding_completed';
  duration_ms?: number;
  agent_count?: number;
  detection_method?: 'poll' | 'manual_check' | 'native_create';
} | {
  event: 'onboarding_step_completed' | 'onboarding_step_failed';
  step: OnboardingTelemetryStep;
  duration_ms?: number;
  error_code?:
    | 'project_create_failed'
    | 'sample_run_failed'
    | 'provider_status_failed'
    | 'agent_check_failed';
  provider_readiness?: 'ready' | 'not_ready' | 'unknown';
  agent_count?: number;
  detection_method?: 'poll' | 'manual_check' | 'native_create';
};

export function currentOnboardingRoute(): 'desktop' | 'web' {
  return typeof window !== 'undefined' && window.agentuseDesktop ? 'desktop' : 'web';
}

/** Best-effort onboarding reporting; names, paths, and prompt text are never accepted. */
export function reportOnboardingTelemetry(payload: OnboardingTelemetryPayload): void {
  sendTelemetry({ ...payload, onboarding_route: currentOnboardingRoute() });
}

export type ApprovalRow = ApprovalSummary & { project: string };

export interface ApprovalsListPayload {
  success: true;
  multiProject: boolean;
  approvals: ApprovalRow[];
  buckets: {
    pending: ApprovalRow[];
    completed: ApprovalRow[];
    expired: ApprovalRow[];
  };
  window: { days: number | 'all'; createdAfter?: number };
  errors: Array<{ projectId: string; message: string }>;
  nextCursor?: string;
  limit?: number;
}

export function fetchApprovals(options: { days?: string | undefined; project?: string | undefined; limit?: number | undefined; cursor?: string | undefined } = {}): Promise<ApprovalsListPayload> {
  return getJson('/api/approvals', {
    days: options.days, project: options.project, view: 'buckets',
    ...(options.limit !== undefined && { limit: String(options.limit) }), cursor: options.cursor,
  });
}

export function approvalsEventUrl(options: { days?: string | undefined; project?: string | undefined } = {}): string {
  const url = new URL(daemonUrl('/api/approvals/events'), location.origin);
  if (options.days !== undefined) url.searchParams.set('days', options.days);
  if (options.project !== undefined) url.searchParams.set('project', options.project);
  url.searchParams.set('view', 'buckets');
  return url.toString();
}

export interface ApprovalStatusPayload {
  success: true;
  sessionId: string;
  status: string;
  approval: ApprovalPageInfo;
  logs: ApprovalLogEntry[];
  logsTotal?: number;
  decision: unknown;
}

export function fetchApprovalStatus(sessionId: string, token: string, project?: string): Promise<ApprovalStatusPayload> {
  return getJson(`/approvals/${encodeURIComponent(sessionId)}/status`, { token, project });
}

export function postApprovalDecision(sessionId: string, body: {
  status: string;
  comment?: string;
  /** Option id picked on a pick-among-options gate; required with approve there. */
  choice?: string;
  remember?: string;
  resumeToken: string;
  project?: string;
}): Promise<{ sessionId: string; status: string }> {
  return postJson(`/approvals/${encodeURIComponent(sessionId)}/decision`, body);
}

export function postApprovalContinue(sessionId: string, body: {
  prompt: string;
  resumeToken: string;
  project?: string;
}): Promise<{ sessionId: string; status: string }> {
  return postJson(`/approvals/${encodeURIComponent(sessionId)}/continue`, body);
}

// --- Unified session page (/sessions/:id) -----------------------------------
// Auth is the per-session view token in the query string (?token=); the gate's
// resumeToken travels in the POST body. These mirror the /approvals/:id/* twins
// but against the canonical session routes the SPA navigates to.

function withToken(path: string, token?: string): string {
  return token ? `${path}?token=${encodeURIComponent(token)}` : path;
}

export function fetchSessionStatus(sessionId: string, token: string | undefined, project?: string, logsLimit?: number): Promise<ApprovalStatusPayload> {
  return getJson(`/sessions/${encodeURIComponent(sessionId)}/status`, {
    token, project, logs: '1',
    ...(logsLimit !== undefined && { logsLimit: String(logsLimit) }),
  });
}

export interface SessionArtifact {
  name: string;
  title?: string;
  type: string;
  group: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionArtifactsPayload {
  success: true;
  artifacts: SessionArtifact[];
}

export function fetchSessionArtifacts(
  sessionId: string,
  token: string | undefined,
  project?: string,
  signal?: AbortSignal
): Promise<SessionArtifactsPayload> {
  return getJson(
    `/sessions/${encodeURIComponent(sessionId)}/artifacts-list`,
    { token, project },
    signal ? { signal } : {}
  );
}

export interface SessionContextResponse {
  success: true;
  context: SessionContextPayload;
}

/**
 * The context-stack diagnostic for one session. The endpoint is
 * `context-stack`, not `context`, because `/sessions/:id/context` is the page
 * that renders it.
 */
export function fetchSessionContext(
  sessionId: string,
  token: string | undefined,
  project?: string,
  signal?: AbortSignal
): Promise<SessionContextResponse> {
  return getJson(
    `/sessions/${encodeURIComponent(sessionId)}/context-stack`,
    { token, project },
    signal ? { signal } : {}
  );
}

export type SessionLearningSource = 'auto' | 'approval' | 'manual';

export type { LearningState, LearningChannel };

export interface SessionLearning {
  id: string;
  category: string;
  title: string;
  instruction: string;
  confidence: number;
  source: SessionLearningSource;
  extractedAt: string;
  /** Session the learning was captured in; absent for legacy entries and agent-level rules. */
  sessionId?: string;
  state?: LearningState;
  /** Times sent to the model — cost, not evidence it worked (that is approvedRuns). */
  injectedCount?: number;
  /** Capture channel; absent for entries stored before channels existed. */
  channel?: LearningChannel;
  /** Why the vet set this entry aside. Present only when state is 'quarantined'. */
  quarantineReason?: string;
  reasserted?: number;
  approvedRuns?: number;
  /** Whether this rule is one of the ones actually put in front of the model. */
  injected?: boolean;
}

/** Counts behind the "N of M apply per run" line. Absent on older responses. */
export interface LearningSummary {
  cap: number;
  active: number;
  injected: number;
  dormant: number;
  graduated: number;
  retired: number;
  /** Entries the vet set aside with a reason. Absent on older responses. */
  quarantined?: number;
  /** Store counts per capture channel ('legacy' for pre-channel entries),
   *  retired excluded. Absent on older responses. */
  byChannel?: Record<string, number>;
}

/** The server's `ConsolidationChange`, under the name the UI calls it. The
 *  sentences in `TidyRemaining` are written server-side so the two surfaces
 *  cannot word the same rule differently. */
export type { TidyChange, TidyRemaining };

export interface TidyResult {
  ran: boolean;
  model?: string;
  activeBefore: number;
  activeAfter: number;
  cap: number;
  /** Passes over the file this press made. */
  rounds?: number;
  remaining?: TidyRemaining;
  changes: TidyChange[];
  merged: number;
  rewritten: number;
  retired: number;
  graduated: string[];
  graduationSkipped?: string;
  diffs: { learnings: string; agentFile?: string };
  undoId?: string;
  note?: string;
}

/** A tidy-up in flight. Minutes of model work, so the page it runs on polls
 *  this rather than holding a request open. */
export interface TidyJob {
  id: string;
  project: string;
  path: string;
  status: 'running' | 'done' | 'error' | 'undone';
  /** Deciding what relates to what, writing the replacement rules, then saving. */
  phase: 'deciding' | 'writing' | 'applying' | 'done';
  /** Units of this phase finished, out of `total`. */
  step: number;
  total: number;
  /** Which pass over the file this is; a big file needs several. */
  round: number;
  maxRounds: number;
  projectedActive: number;
  cap: number;
  dryRun: boolean;
  startedAt: number;
  finishedAt?: number;
  error?: string;
}

export interface SessionLearningsPayload {
  success: true;
  learnings: SessionLearning[];
  summary?: LearningSummary;
  /** Which agent a tidy-up would rewrite. Server-supplied rather than assembled
   *  by each panel: on a sub-agent session the rules on screen belong to the
   *  parent agent, not the session's own, and only the server knows which. Its
   *  absence is what hides the button. */
  tidyTarget?: { project: string; runPath: string };
  /** Where this agent's learnings are stranded at the pre-0.17 location beside
   *  the agent file, if they are. Absent is the normal case. A path and not a
   *  sentence: the server should not be writing the panel's copy. */
  strandedAt?: string;
  tidy?: TidyResult;
  job?: TidyJob;
  /** A tidy-up running right now, so the panel can point at it instead of
   *  offering to start one that would just join it. */
  runningTidy?: { jobId: string };
  /** The last applied tidy-up, so a page loaded later can still offer Undo. */
  lastTidy?: { jobId: string; finishedAt: number };
  undone?: boolean;
}

export function fetchSessionLearnings(sessionId: string, token: string | undefined, project?: string): Promise<SessionLearningsPayload> {
  return getJson(`/sessions/${encodeURIComponent(sessionId)}/learnings`, { token, project });
}

export function addSessionLearning(sessionId: string, token: string | undefined, body: {
  instruction: string;
  project?: string;
}): Promise<SessionLearningsPayload> {
  return postJson(withToken(`/sessions/${encodeURIComponent(sessionId)}/learnings`, token), body);
}

/** "Every time": write the rule into the run's agent file. */
export function addSessionAgentRule(sessionId: string, token: string | undefined, body: {
  instruction: string;
  project?: string;
}): Promise<{ success: true; changed: boolean; version: string }> {
  return postJson(withToken(`/sessions/${encodeURIComponent(sessionId)}/agent-rule`, token), body);
}

export function discardSessionLearning(sessionId: string, learningId: string, token: string | undefined, body: {
  project?: string;
} = {}): Promise<SessionLearningsPayload> {
  return postJson(withToken(`/sessions/${encodeURIComponent(sessionId)}/learnings/${encodeURIComponent(learningId)}/discard`, token), body);
}

/** Agent-level learnings: the agent's full store, unfiltered by session. */
export function fetchAgentLearnings(project: string, runPath: string): Promise<SessionLearningsPayload> {
  return getJson('/api/agents/learnings', { project, path: runPath });
}

export function addAgentLearning(project: string, runPath: string, instruction: string): Promise<SessionLearningsPayload> {
  return postJson('/api/agents/learnings', { project, path: runPath, instruction });
}

export function discardAgentLearning(project: string, runPath: string, learningId: string): Promise<SessionLearningsPayload> {
  return postJson('/api/agents/learnings/discard', { project, path: runPath, id: learningId });
}

/**
 * Start a tidy-up: merge, sharpen, retire and make permanent, until every
 * correction counts. Returns as soon as the job is queued — the work itself
 * takes minutes, and {@link fetchAgentLearningsTidy} follows it.
 */
export function startAgentLearningsTidy(project: string, runPath: string, dryRun = false): Promise<{ success: true; job: TidyJob }> {
  return postJson('/api/agents/learnings/tidy', { project, path: runPath, dryRun });
}

/** Progress while a tidy-up runs, its result once it lands. Without `jobId` it
 *  answers with the agent's last applied tidy-up. */
export function fetchAgentLearningsTidy(project: string, runPath: string, jobId?: string): Promise<SessionLearningsPayload> {
  return getJson('/api/agents/learnings/tidy', { project, path: runPath, job: jobId });
}

/** Restore the corrections file AND the agent file to their pre-tidy state. */
export function undoAgentLearningsTidy(project: string, runPath: string): Promise<SessionLearningsPayload> {
  return postJson('/api/agents/learnings/undo', { project, path: runPath });
}

export function postSessionDecision(sessionId: string, token: string | undefined, body: {
  status: string;
  comment?: string;
  /** Option id picked on a pick-among-options gate; required with approve there. */
  choice?: string;
  remember?: string;
  resumeToken: string;
  project?: string;
  /** Which agent definition the resumed run uses; omitted keeps the one it started with. */
  agentVersion?: 'saved' | 'latest';
}): Promise<{ sessionId: string; status: string }> {
  return postJson(withToken(`/sessions/${encodeURIComponent(sessionId)}/decision`, token), body);
}

export function postSessionContinue(sessionId: string, token: string | undefined, body: {
  prompt: string;
  project?: string;
  agentVersion?: 'saved' | 'latest';
}): Promise<{ sessionId: string; status: string }> {
  return postJson(withToken(`/sessions/${encodeURIComponent(sessionId)}/continue`, token), body);
}

/** Resume a parent by retrying its recoverable interrupted sub-agent. */
export function postSessionResume(sessionId: string, token: string | undefined, body: {
  project?: string;
} = {}): Promise<{ sessionId: string; status: string }> {
  return postJson(withToken(`/sessions/${encodeURIComponent(sessionId)}/resume`, token), body);
}

// Roll an ended (error/completed) session back to its suspended approval gate so
// the reviewer can retry a resume that failed downstream. No resumeToken needed:
// the view token authorizes it, and the gate keeps its original token.
/** The session page opened on an ended run: stamp it reviewed (idempotent). */
export function postSessionReviewed(sessionId: string, token: string | undefined, body: {
  project?: string;
} = {}): Promise<{ sessionId: string; reviewedAt: number; alreadyReviewed: boolean }> {
  return postJson(withToken(`/sessions/${encodeURIComponent(sessionId)}/reviewed`, token), body);
}

export function postSessionReopen(sessionId: string, token: string | undefined, body: {
  project?: string;
} = {}): Promise<{ sessionId: string; status: string }> {
  return postJson(withToken(`/sessions/${encodeURIComponent(sessionId)}/reopen`, token), body);
}

// A stop on a session suspended on an approval gate is delivered as a REJECT
// decision (202 { status: 'resuming', rejected: true }) so the agent can
// record the rejection before ending; otherwise the tree is hard-stopped
// (200 { success: true, stopped: [...] }).
export type StopSessionResult =
  | {
    success: true;
    sessionId: string;
    stopped: Array<{ sessionId: string; agentId: string; agentName: string; wasStatus: string; stopped: boolean; dismissed?: boolean }>;
    rejected?: undefined;
  }
  | { sessionId: string; status: string; rejected: true };

export function postSessionStop(sessionId: string, token: string | undefined, body: {
  project?: string;
  reason?: string;
  force?: boolean;
}): Promise<StopSessionResult> {
  return postJson(withToken(`/sessions/${encodeURIComponent(sessionId)}/stop`, token), body);
}

export interface StoresIndexPayload {
  success: true;
  multiProject: boolean;
  stores: StoreBrowserSummary[];
  errors: Array<{ projectId: string; storeName?: string; message: string }>;
}

export function fetchStores(project?: string): Promise<StoresIndexPayload> {
  return getJson('/api/stores', { project });
}

export interface StoreRowsPayload {
  success: true;
  multiProject: boolean;
  store: string;
  rows: StoreBrowserRows[];
  errors: Array<{ projectId: string; message: string }>;
}

export function fetchStoreRows(storeName: string, project?: string): Promise<StoreRowsPayload> {
  return getJson(`/api/stores/${encodeURIComponent(storeName)}`, { project });
}

export interface StoreItemPayload {
  success: true;
  multiProject: boolean;
  store: string;
  project: string;
  item: StoreItem;
  /** The item this one was derived from, resolved inside the same store. */
  parent: StoreItemRef | null;
  /** Items in the same store whose `parentId` is this item. */
  children: StoreItemRef[];
}

export function fetchStoreItem(storeName: string, itemId: string, project?: string): Promise<StoreItemPayload> {
  return getJson(`/api/stores/${encodeURIComponent(storeName)}/${encodeURIComponent(itemId)}`, { project });
}

/**
 * Display identity from an `ABOUT.md` sitting in the directory it describes
 * (#156). Labels only, never behavior: `name` replaces the directory name,
 * `description` replaces the absolute path, `body` renders on the detail
 * surface. Absent file means absent field, and the UI falls back to paths.
 */
export type { AboutInfo };

export interface ProjectInfo {
  id: string;
  path: string;
  scope?: string;
  agentCount: number;
  scheduleCount: number;
  about?: AboutInfo;
}

export interface InfoPayload {
  version: string;
  /** Set when the daemon runs from a git checkout, not a published release. */
  dev?: boolean;
  update?: {
    currentVersion: string;
    latestVersion: string;
    packageManager: 'npm' | 'pnpm' | 'bun' | 'yarn';
    command: string;
  };
  default: string | null;
  /** Externally reachable base URL (serve.publicUrl / --public-url), else the listen address. */
  publicUrl?: string;
  capabilities?: {
    projectFolderPicker: boolean;
  };
  projects: ProjectInfo[];
}

/** Coding agents on runs, newest first: the Mac app's Claude chats, and other agents seen through their tool calls. */
export function fetchRunChats(): Promise<{ success: true; chats: RunChatSummary[]; agents: CodingAgentActivitySummary[] }> {
  return getJson('/api/run-chats');
}

export function fetchInfo(): Promise<InfoPayload> {
  return getJson('/api');
}

/** This daemon's line to AgentUse Cloud; `mcpUrl` once the computer is connected. `enabled`: Cloud is shown (it is in preview). */
export function fetchCloudState(): Promise<{ status: string; enabled?: boolean; account?: string; mcpUrl?: string }> {
  return getJson('/api/cloud');
}

export type { CodingAgentCliId, CodingAgentId, CodingAgentStatus };

/** `via`: whether coding agents reach AgentUse through AgentUse Cloud or this computer's own address. */
export type CodingAgentsVia = 'cloud' | 'this-mac';

export function fetchCodingAgents(): Promise<{ success: true; via: CodingAgentsVia; agents: CodingAgentStatus[] }> {
  return getJson('/api/coding-agents');
}

export function setUpCodingAgent(id: CodingAgentId): Promise<{ success: true; agent: CodingAgentStatus }> {
  return postJson('/api/coding-agents/setup', { id });
}

export interface CodingAgentCliOption {
  id: CodingAgentCliId;
  name: string;
}

export interface TerminalAppOption {
  id: string;
  name: string;
}

/** The coding agent programs and terminal apps this computer has. A remote dashboard gets a 403 and offers the prompt to copy instead. */
export function fetchCodingAgentClis(): Promise<{ success: true; canLaunch: boolean; clis: CodingAgentCliOption[]; terminals?: TerminalAppOption[]; terminal?: string; chatAgent?: CodingAgentCliId }> {
  return getJson('/api/coding-agents/clis');
}

/** Saves the terminal app a hand-off opens in. */
export function saveHandoffTerminal(terminal: string): Promise<{ success: true; terminal: string }> {
  return postJson('/api/coding-agents/terminal', { terminal });
}

/** Closes one coding agent's card on a run. It comes back if that agent works on the run again. */
export function dismissCodingAgentActivity(project: string, sessionId: string, client: string): Promise<{ success: true }> {
  return postJson(`/api/sessions/${encodeURIComponent(sessionId)}/agent-activity/dismiss`, { project, client });
}

/** Saves the coding agent the Mac app opens beside a run. */
export function saveChatAgent(agent: CodingAgentCliId): Promise<{ success: true; chatAgent: CodingAgentCliId }> {
  return postJson('/api/coding-agents/chat', { agent });
}

/** Opens the coding agent in Terminal on this computer with the reviser's findings for one change set. */
export function handOffChangeset(projectId: string, changesetId: string, cli: CodingAgentCliId): Promise<{ success: true; cli: CodingAgentCliOption; terminal?: TerminalAppOption }> {
  return postJson('/api/coding-agents/handoff', { projectId, changesetId, cli });
}

export function createManagedProject(name: string): Promise<{ success: true; project: ProjectInfo }> {
  return postJson('/api/projects', { name });
}

export function attachExistingProject(path: string): Promise<{ success: true; project: ProjectInfo }> {
  return postJson('/api/projects/attach', { path });
}

export function removeProject(id: string): Promise<{ success: true }> {
  return deleteJson(`/api/projects/${encodeURIComponent(id)}`);
}

export async function pickProjectFolder(): Promise<string | null> {
  if (typeof window !== 'undefined' && window.agentuseDesktop?.chooseProjectFolder) {
    return window.agentuseDesktop.chooseProjectFolder();
  }
  const result = await postJson<{ success: true; path: string | null }>('/api/projects/pick-folder', {});
  return result.path;
}

export type AgentRow = AgentSummary;

/** Folder-level `ABOUT.md`: names a directory that groups agents (#156). */
export interface DirAbout {
  projectId: string;
  /** Project-relative directory path, the same notation agent `path` uses. */
  path: string;
  about: AboutInfo;
}

export interface AgentsPayload {
  success: true;
  agents: AgentRow[];
  errors: Array<{ projectId: string; path: string; message: string }>;
  /** Only directories that actually have an ABOUT.md; often absent. */
  dirs?: DirAbout[];
}

export function fetchAgents(): Promise<AgentsPayload> {
  return getJson('/api/agents');
}

export interface AgentCreationSkillEntry {
  name: string;
  source: 'project' | 'global';
  ambiguous?: boolean;
}

export interface AgentCreationSkillPool {
  /** The project the counts were read from; absent when none is selected. */
  project?: string;
  counts: { project: number; global: number; ambiguous: number };
  items: AgentCreationSkillEntry[];
}

export interface AgentCreationOptionsPayload {
  success: true;
  providers: AgentCreationProvider[];
  projects: Array<{ id: string; path: string; scope?: string }>;
  default: string | null;
  /** Absent on daemons older than the draft-and-refine flow. */
  skills?: AgentCreationSkillPool;
}

export function fetchAgentCreationOptions(project?: string): Promise<AgentCreationOptionsPayload> {
  return getJson('/api/agents/create', { project });
}

export function startAgentCreationSession(input: {
  project: string;
  name?: string;
  description?: string;
  objective: string;
  model: string;
  reasoning?: ReasoningLevel;
  schedule?: string;
  guided?: boolean;
  /** Short evidence line carried from the discovery idea onto the brief card. */
  evidence?: string;
}): Promise<{ success: true; job: OnboardingJobHandle }> {
  return postJson('/api/agents', input);
}

export interface AgentDraftPayload extends AgentDraftRecord {
  sessionToken?: string;
  sessionHref: string;
}

export function fetchAgentDraft(jobId: string, project: string): Promise<{ success: true; draft: AgentDraftPayload }> {
  return getJson(`/api/agents/drafts/${encodeURIComponent(jobId)}`, { project });
}

function draftActionPath(jobId: string, action: string, project: string): string {
  return `/api/agents/drafts/${encodeURIComponent(jobId)}/${action}?project=${encodeURIComponent(project)}`;
}

export function requestAgentDraftChanges(
  jobId: string,
  project: string,
  prompt: string,
): Promise<{ sessionId: string; status: string }> {
  return postJson(draftActionPath(jobId, 'request-changes', project), { prompt });
}

export function saveAgentDraft(jobId: string, project: string): Promise<{ success: true; agent: AgentRow }> {
  return postJson(draftActionPath(jobId, 'save', project), {});
}

export function discardAgentDraft(jobId: string, project: string): Promise<{ success: true; draft: AgentDraftPayload }> {
  return postJson(draftActionPath(jobId, 'discard', project), {});
}

export function startAgentDraftTestRun(
  jobId: string,
  project: string,
): Promise<{ success: true; testRun: { sessionId: string; draftIndex: number; sessionToken?: string } }> {
  return postJson(draftActionPath(jobId, 'test-run', project), {});
}

export type { ProjectAgentSuggestion };

export interface ProjectDiscoveryPayload {
  success: true;
  model: string;
  projectName: string;
  summary: string;
  inspectedFiles: number;
  suggestions: ProjectAgentSuggestion[];
}

export interface OnboardingJobHandle {
  id: string;
  sessionId: string;
  projectId: string;
  kind: 'project-discovery' | 'agent-creation' | 'agent-revision';
  status: 'running' | 'completed' | 'error';
  /** Absent on jobs created by older daemons; treat those as already running. */
  phase?: 'preparing' | 'running';
  model: string;
  createdAt: number;
  sessionToken?: string;
}

/** A creator session that finished with a draft waiting for review. */
export interface AgentDraftJobResult {
  kind: 'draft';
  jobId: string;
  projectId: string;
}

export type OnboardingJob = OnboardingJobHandle & {
  result?: ProjectDiscoveryPayload | { success: true; agent: AgentRow } | AgentDraftJobResult;
  error?: { code: string; message: string };
};

export function startProjectDiscoverySession(project: string, model: string): Promise<{ success: true; job: OnboardingJobHandle }> {
  return postJson('/api/onboarding/discovery', { project, model });
}

export function startOnboardingAgentCreation(input: {
  project: string;
  name: string;
  description: string;
  objective: string;
  model: string;
  schedule: string;
  /** Files the idea cited, carried onto the draft's brief card. */
  evidence?: string;
}): Promise<{ success: true; job: OnboardingJobHandle }> {
  return postJson('/api/agents', { ...input, guided: true });
}

export function fetchInternalAgentJob(id: string): Promise<{ success: true; job: OnboardingJob }> {
  return getJson(`/api/internal-agent-jobs/${encodeURIComponent(id)}`);
}

export interface AgentRevisionSummary extends Omit<AgentRevisionRecord, 'proposedSource' | 'previousSource'> {
  href?: string;
}

export function fetchAgentRevisions(
  project: string,
  path: string,
): Promise<{ success: true; revisions: AgentRevisionSummary[] }> {
  return getJson('/api/agents/revisions', { project, path });
}

export function fetchSessionRevisions(
  sessionId: string,
  token?: string,
  project?: string,
): Promise<{ success: true; revisions: AgentRevisionSummary[] }> {
  return getJson(`/sessions/${encodeURIComponent(sessionId)}/revisions`, { token, project });
}

export function startAgentRevision(input: {
  sessionId: string;
  token?: string;
  project?: string;
  instruction: string;
  model: string;
  reasoning?: ReasoningLevel;
}): Promise<{ success: true; job: OnboardingJobHandle }> {
  const path = withToken(`/sessions/${encodeURIComponent(input.sessionId)}/revisions`, input.token);
  return postJson(path, {
    ...(input.project && { project: input.project }),
    instruction: input.instruction,
    model: input.model,
    ...(input.reasoning && { reasoning: input.reasoning }),
  });
}

/** Revise an agent from its current source, with no run as evidence. The
 *  agent page uses this when the agent has not finished a run yet. */
export function startAgentFileRevision(input: {
  project: string;
  path: string;
  instruction: string;
  model: string;
  reasoning?: ReasoningLevel;
}): Promise<{ success: true; job: OnboardingJobHandle }> {
  return postJson('/api/agents/revisions', {
    project: input.project,
    path: input.path,
    instruction: input.instruction,
    model: input.model,
    ...(input.reasoning && { reasoning: input.reasoning }),
  });
}

export function fetchAgentRevision(
  revisionSessionId: string,
  token?: string,
  project?: string,
): Promise<{ success: true; revision: Omit<AgentRevisionRecord, 'previousSource'> & { baseSource?: string; originHref?: string } }> {
  return getJson(`/agent-revisions/${encodeURIComponent(revisionSessionId)}`, { token, project });
}

export function postAgentRevisionAction(
  revisionSessionId: string,
  action: 'apply' | 'discard' | 'restore' | 'cancel',
  project?: string,
): Promise<{ success: true; revision: Omit<AgentRevisionRecord, 'previousSource'> }> {
  const query = project ? `?project=${encodeURIComponent(project)}` : '';
  return postJson(`/agent-revisions/${encodeURIComponent(revisionSessionId)}/${action}${query}`, {});
}

export function startAgentRevisionTestRun(
  revisionSessionId: string,
  project?: string,
): Promise<{ success: true; testRun: { sessionId: string; draftIndex: number; sessionToken?: string } }> {
  const query = project ? `?project=${encodeURIComponent(project)}` : '';
  return postJson(`/agent-revisions/${encodeURIComponent(revisionSessionId)}/test-run${query}`, {});
}

export function requestAgentRevisionChanges(
  revisionSessionId: string,
  prompt: string,
  project?: string,
): Promise<{ sessionId: string; status: string }> {
  const query = project ? `?project=${encodeURIComponent(project)}` : '';
  return postJson(`/agent-revisions/${encodeURIComponent(revisionSessionId)}/request-changes${query}`, { prompt });
}

/* ── Changesets ───────────────────────────────────────────────────────────────
   The multi-file successor to drafts and revisions. One record covers create
   and revise: the model stages files, the operator reviews them together, and
   Apply writes the whole set or none of it. */

/** A file row without its body: what the list endpoint returns. */
export type ChangesetFileSummary = Omit<ChangesetFile, 'content' | 'patch'>;

export interface ChangesetProposalSummary extends Omit<ChangesetProposal, 'files'> {
  files: ChangesetFileSummary[];
}

/** Every `proposals[].files[].content` and `patch` stripped, for cheap lists. */
export interface ChangesetSummary extends Omit<ChangesetRecord, 'proposals'> {
  proposals: ChangesetProposalSummary[];
}

export interface ChangesetPayload {
  changeset: ChangesetRecord;
  /** Source session detail link, including its own view token when required. */
  originHref?: string;
  /** Present when the caller needs it to follow the authoring session log. */
  sessionToken?: string;
  /** Present when the latest proposal blamed AgentUse itself: a pre-filled
   *  bug report the reviewer can open and file. */
  report?: UpstreamIssueReport;
}

export interface UpstreamIssueReport {
  repo: string;
  title: string;
  body: string;
  url: string;
}

/** Files Restore left alone because they were hand-edited after Apply. */
export type { ChangesetSkippedFile };

function changesetBase(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/changesets`;
}

function changesetActionPath(projectId: string, sessionId: string, action: string): string {
  return `${changesetBase(projectId)}/${encodeURIComponent(sessionId)}/${action}`;
}

/** Every changeset in the project, or only those targeting one file. */
export function fetchProjectChangesets(
  projectId: string,
  target?: string,
): Promise<{ changesets: ChangesetSummary[] }> {
  return getJson(changesetBase(projectId), { target });
}

export function fetchChangeset(projectId: string, sessionId: string): Promise<ChangesetPayload> {
  return getJson(`${changesetBase(projectId)}/${encodeURIComponent(sessionId)}`);
}

export function startChangeset(projectId: string, input: {
  mode: ChangesetMode;
  instruction: string;
  model: string;
  /** Thinking effort for the authoring session; the server default applies when absent. */
  reasoning?: ReasoningLevel;
  /** Revise only: the project-relative agent path being changed. */
  target?: string;
  /** Revise from a run: the session whose transcript is the evidence. */
  originSessionId?: string;
}): Promise<ChangesetPayload> {
  return postJson(changesetBase(projectId), {
    mode: input.mode,
    instruction: input.instruction,
    model: input.model,
    ...(input.reasoning && { reasoning: input.reasoning }),
    ...(input.target && { target: input.target }),
    ...(input.originSessionId && { originSessionId: input.originSessionId }),
  });
}

export function postChangesetAction(
  projectId: string,
  sessionId: string,
  action: 'apply' | 'discard' | 'cancel',
): Promise<{ success: true; changeset: ChangesetRecord }> {
  return postJson(changesetActionPath(projectId, sessionId, action), {});
}

export function restoreChangeset(
  projectId: string,
  sessionId: string,
): Promise<{ success: true; changeset: ChangesetRecord; skipped: ChangesetSkippedFile[] }> {
  return postJson(changesetActionPath(projectId, sessionId, 'restore'), {});
}

export function requestChangesetChanges(
  projectId: string,
  sessionId: string,
  request: string,
): Promise<{ success: true; changeset: ChangesetRecord }> {
  return postJson(changesetActionPath(projectId, sessionId, 'request-changes'), { request });
}

export function startChangesetTestRun(
  projectId: string,
  sessionId: string,
): Promise<{ success: true; testRun: { sessionId: string; proposalIndex: number; sessionToken?: string } }> {
  return postJson(changesetActionPath(projectId, sessionId, 'test-run'), {});
}

export interface AgentDetailMeta {
  filesystem?: string[];
  bashCommands?: number;
  gated?: string[];               // bash patterns that run only after human approval
  awaitHuman?: boolean;
  skills: { auto: boolean; trusted: boolean; explicit: string[] };
  mcpServers: string[];
  subagents: string[];
  approval?: boolean;
  channels: string[];
  timeout?: number;
  maxSteps?: number;
  version?: string;
}

export interface AgentDetailPayload {
  success: true;
  projectId: string;
  path: string;
  runPath: string;
  name: string;
  description?: string;
  model: string;
  schedule?: string;
  scheduleHuman?: string;
  scheduleEnabled?: boolean;
  metadata?: Record<string, unknown>;
  /** Raw `.agentuse` text; absent when the deployment hides agent source (serve.hideAgentSource). */
  source?: string;
  sourceHidden?: true;
  meta: AgentDetailMeta;
}

/** Capabilities summary + raw `.agentuse` source for the agent hub page. */
export function fetchAgentDetail(project: string, runPath: string): Promise<AgentDetailPayload> {
  return getJson('/api/agents/detail', { project, path: runPath });
}

export interface AgentMcpServer {
  name: string;
  transport: 'http' | 'stdio';
  host?: string;
  /** `token` = a bearer token or Authorization header from config; `needs-token` = the
   *  server refuses without one and offers no OAuth login; `none` = no login. */
  auth: 'none' | 'token' | 'needs-token' | 'logged-in' | 'needs-login';
  /** OAuth only: other agents using the same server URL, which share this login. */
  sharedWith?: number;
}

export function fetchAgentMcpServers(project: string, runPath: string): Promise<{ success: true; servers: AgentMcpServer[] }> {
  return getJson('/api/agents/mcp', { project, path: runPath });
}

export function startAgentMcpLogin(project: string, runPath: string, server: string): Promise<{ success: true; authorizationUrl: string }> {
  return postJson('/api/agents/mcp/login', { project, path: runPath, server });
}

export function logoutAgentMcpServer(project: string, runPath: string, server: string): Promise<{ success: true }> {
  return postJson('/api/agents/mcp/logout', { project, path: runPath, server });
}

/** The followed agents, as `${projectId}::${path}` keys in follow order. */
export function fetchFollowing(): Promise<{ success: true; agents: string[] }> {
  return getJson('/api/following');
}

export function setFollowing(key: string, following: boolean): Promise<{ success: true; agents: string[] }> {
  return postJson('/api/following', { key, following });
}

/** Adds keys not already followed (the one-time import of local pins). */
export function addFollowing(keys: string[]): Promise<{ success: true; agents: string[] }> {
  return postJson('/api/following', { add: keys });
}

export function setAgentSchedulePaused(project: string, path: string, paused: boolean): Promise<{ success: true; paused: boolean; scheduleEnabled: boolean }> {
  return postJson('/api/schedules/state', { project, path, paused });
}

export interface DetachedRunResponse {
  success: true;
  sessionId: string;
  status: string;
  /** Per-session view token, present only on token-gated (api-key) daemons. */
  token?: string;
}

/**
 * Start an agent run in the background and resolve with its (pre-assigned)
 * session id immediately, so the caller can navigate to the live session view.
 * An optional `prompt` is appended to the agent's instructions for this run
 * only (powers the "Run with Custom Instruction" action).
 */
export function runAgentDetached(
  agent: string,
  project: string | undefined,
  custom?: { instruction?: string; model?: string },
): Promise<DetachedRunResponse> {
  // project is omitted on single-project daemons (the server falls back to its
  // only/default project), e.g. when launched from a session view with no
  // ?project= in the URL.
  const body: Record<string, unknown> = {
    agent,
    ...(project ? { project } : {}),
    detach: true,
    reportedSurface: 'web_ui',
  };
  if (custom?.instruction?.trim()) body.prompt = custom.instruction.trim();
  if (custom?.model?.trim()) body.model = custom.model.trim();
  return postJson('/api/run', body);
}

/** Start the zero-file, demo-model first-run guide from an empty dashboard. */
export function runOnboardingDetached(project?: string): Promise<DetachedRunResponse> {
  return postJson('/api/onboarding/run', project ? { project } : {});
}

export interface ProviderSetupPayload {
  availableExternalPlugins?: readonly string[];
  success: true;
  catalog: readonly ProviderCatalogEntry[];
  pluginRegistry: readonly ProviderPluginRegistryEntry[];
  installedPlugins: readonly InstalledProviderPluginEntry[];
  status: ProviderStatus;
}

/**
 * `deferReadiness` skips plugin check() hooks server-side so the list arrives
 * fast; rows that skipped a check carry `checkPending` until
 * `fetchProviderReadiness()` settles them.
 */
export function fetchProviderSetup(options: { deferReadiness?: boolean } = {}): Promise<ProviderSetupPayload> {
  return getJson(options.deferReadiness ? '/api/providers?readiness=defer' : '/api/providers');
}

export function fetchProviderReadiness(options: { provider?: string; force?: boolean } = {}): Promise<{ success: true; providers: ProviderReadinessResult[] }> {
  const query = new URLSearchParams();
  if (options.provider) query.set('provider', options.provider);
  if (options.force) query.set('force', 'true');
  return getJson(`/api/providers/readiness${query.size ? `?${query}` : ''}`);
}

/** Fold deferred readiness results into a snapshot's provider rows. */
export function applyProviderReadiness(payload: ProviderSetupPayload, results: ProviderReadinessResult[]): ProviderSetupPayload {
  const byId = new Map(results.map((result) => [result.id, result]));
  return {
    ...payload,
    status: {
      ...payload.status,
      providers: payload.status.providers.map((provider) => {
        const result = byId.get(provider.id);
        if (!result) return provider;
        const { checkPending: _pending, actionRequired: _action, readiness: _readiness, health: _health, ...rest } = provider;
        return { ...rest, configured: result.configured, ...(result.readiness && { readiness: result.readiness }), ...(result.health && { health: result.health }), ...(result.sources && { sources: result.sources }), ...(result.actionRequired && { actionRequired: result.actionRequired }) };
      }),
    },
  };
}

export function saveProviderApiKey(provider: string, key: string): Promise<ProviderSetupPayload> {
  return postJson('/api/providers/api-key', { provider, key });
}

export function startProviderOAuth(provider: string): Promise<{
  success: true;
  flowId: string;
  provider: 'openai';
  authorizationUrl: string;
  expiresAt: number;
}> {
  return postJson('/api/providers/oauth/start', { provider });
}

export function completeProviderOAuth(flowId: string, code: string): Promise<ProviderSetupPayload> {
  return postJson('/api/providers/oauth/complete', { flowId, code });
}

export function installProviderPlugin(plugin: string): Promise<ProviderSetupPayload> {
  return postJson('/api/providers/plugins/install', { plugin });
}

export function installUnreviewedProviderPlugin(source: string, commit: string): Promise<ProviderSetupPayload> {
  return postJson('/api/providers/plugins/install-unreviewed', { source, commit });
}

export function inspectProviderPlugin(source: string): Promise<{ success: true; plugin: PluginSourceInspection }> {
  return postJson('/api/providers/plugins/inspect', { source });
}

export type ProviderPluginOAuthStart = {
  success: true;
  connected: true;
  catalog: readonly ProviderCatalogEntry[];
  pluginRegistry: readonly ProviderPluginRegistryEntry[];
  installedPlugins: readonly InstalledProviderPluginEntry[];
  status: ProviderStatus;
} | {
  success: true;
  connected: false;
  flowId: string;
  authorizationUrl: string;
  expiresAt: number;
};

export function startProviderPluginOAuth(plugin: string, reconnect = false): Promise<ProviderPluginOAuthStart> {
  return postJson('/api/providers/plugins/oauth/start', { plugin, reconnect });
}

export function startUnreviewedProviderPluginOAuth(source: string, commit: string): Promise<ProviderPluginOAuthStart> {
  return postJson('/api/providers/plugins/oauth/start-unreviewed', { source, commit });
}

export function completeProviderPluginOAuth(flowId: string, code: string): Promise<ProviderSetupPayload> {
  return postJson('/api/providers/plugins/oauth/complete', { flowId, code });
}

export function updateProviderPlugin(name: string): Promise<ProviderSetupPayload> {
  return postJson('/api/providers/plugins/update', { name });
}

export function cancelProviderOAuth(flowId: string): Promise<{ success: true; cancelled: boolean }> {
  return postJson('/api/providers/oauth/cancel', { flowId });
}

export function removeProviderPlugin(name: string): Promise<ProviderSetupPayload> {
  return postJson('/api/providers/plugins/remove', { name });
}

export function removeProviderCredential(
  provider: string,
  kind: 'oauth' | 'api_key',
  plugin?: { name: string; authMethodId: string },
): Promise<ProviderSetupPayload> {
  return postJson('/api/providers/remove', {
    provider,
    kind,
    ...(plugin ? { pluginName: plugin.name, authMethodId: plugin.authMethodId } : {}),
  });
}

export type { CustomProviderApi, CustomProviderApiSelection };

export function saveCustomProvider(name: string, baseURL: string, api: CustomProviderApiSelection, key?: string, models: string[] = []): Promise<ProviderSetupPayload> {
  return postJson('/api/providers/custom', { name, baseURL, api, ...(key ? { key } : {}), models });
}

export function checkCustomProvider(name: string, baseURL: string, api: CustomProviderApiSelection, key?: string, models: string[] = []): Promise<{
  success: true;
  name: string;
  baseURL: string;
  api: CustomProviderApi;
  models: string[];
}> {
  return postJson('/api/providers/custom/check', { name, baseURL, api, ...(key ? { key } : {}), models });
}

export function refreshCustomProviderModels(name: string): Promise<ProviderSetupPayload> {
  return postJson('/api/providers/custom/refresh', { name });
}

export function removeCustomProvider(name: string): Promise<ProviderSetupPayload> {
  return postJson('/api/providers/custom/remove', { name });
}

export interface SchedulesPayload {
  success: true;
  schedules: SerializedSchedule[];
  /** Project id -> unreadable schedule-state error; that project's schedules are disarmed. */
  stateErrors?: Record<string, string>;
  /** Schedules the daemon paused itself after the same failure twice in a row. */
  autoPaused?: AutoPausedSchedule[];
  /** Schedules whose last fire was held: too many of their approvals were waiting. */
  held?: HeldSchedule[];
}

export interface HeldSchedule {
  project: string;
  /** Project-relative agent path, as `SerializedSchedule.agentPath` gives it. */
  path: string;
  at: number;
  /** Approvals waiting when the run was held. */
  pending: number;
}

export interface AutoPausedSchedule {
  project: string;
  /** Project-relative agent path, as `SerializedSchedule.agentPath` gives it. */
  path: string;
  at: number;
  reason: string;
  /** The run that failed the second time. */
  sessionId: string;
}

/** One agent's current health (GET /api/agent-health, serve/delivery-pace.ts). */
export interface AgentHealth {
  project: string;
  path: string;
  name: string;
  /** Its newest finished run, and whether that run failed. */
  lastRun?: { at: number; failed: boolean };
  /** Agents on a running schedule that deliver often enough to have a pace. */
  pace?: {
    lastDeliveredAt: number;
    usualGapMs: number;
    deliveries: number;
    runsSinceDelivery: number;
    /** Deliveries per day, oldest first. */
    strip: number[];
    quiet: boolean;
  };
}

/** An agent with a pace, as the quiet list shows it. */
export type DeliveryPaceAgent = AgentHealth & { pace: NonNullable<AgentHealth['pace']> };

export function fetchAgentHealth(): Promise<{ success: true; agents: AgentHealth[]; errors: Array<{ projectId: string; message: string }> }> {
  return getJson('/api/agent-health');
}

export function fetchSchedules(): Promise<SchedulesPayload> {
  return getJson('/api/schedules');
}

export type SessionRow = SessionSummary & { project: string };

/** Session list order. The server's default (absent) is last activity. */
export type SessionSort = 'created';

/** Status split of the window, taken before the status filter narrows the page. */
export interface SessionStatusCounts {
  all: number;
  running: number;
  done: number;
  idle: number;
  /** Crashes only; an agent-declared incomplete run is counted separately. */
  failed: number;
  incomplete: number;
}

export interface SessionsPayload {
  success: true;
  sessions: SessionRow[];
  window: { value: string; days?: number | 'all'; hours?: number; updatedAfter?: number };
  agent?: string;
  status?: string;
  triage?: string;
  trigger?: string;
  approval?: string;
  q?: string;
  metric?: string;
  results?: string;
  counts: SessionStatusCounts;
  errors: Array<{ projectId: string; message: string }>;
  nextCursor?: string;
  limit?: number;
}

export function fetchSessions(options: {
  agent?: string | undefined;
  /** One project's runs: two projects can hold an agent of the same name. */
  project?: string | undefined;
  /** '1': only the agents the person follows. */
  following?: '1' | undefined;
  status?: string | undefined;
  triage?: string | undefined;
  trigger?: string | undefined;
  approval?: string | undefined;
  /** Free text matched against agent id/name and the run's final output. */
  q?: string | undefined;
  window?: string | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
  detail?: 'feed' | 'agents' | undefined;
  /** Mock/test runs are excluded server-side by default; 'include' mixes them in, 'only' shows just them. */
  mock?: 'include' | 'only' | undefined;
  /** Only runs that recorded this record_metric name. */
  metric?: string | undefined;
  /** 'unseen': finished runs with results no reviewer has opened yet. */
  results?: 'unseen' | undefined;
  /** 'created': newest start first. Default is last activity. */
  sort?: SessionSort | undefined;
} = {}): Promise<SessionsPayload> {
  return getJson('/api/sessions', {
    agent: options.agent,
    project: options.project,
    following: options.following,
    status: options.status,
    triage: options.triage,
    trigger: options.trigger,
    approval: options.approval,
    q: options.q,
    window: options.window,
    ...(options.limit !== undefined && { limit: String(options.limit) }),
    cursor: options.cursor,
    detail: options.detail,
    mock: options.mock,
    metric: options.metric,
    results: options.results,
    sort: options.sort,
  });
}

// --- Web Push ----------------------------------------------------------------
// Subscriptions are per browser+device; prefs pick which event categories this
// device gets. A device with every category off is dropped server-side.

export type { PushPrefs };

export interface PushSubscriptionKeys {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export function fetchPushPublicKey(): Promise<{ publicKey: string }> {
  return getJson('/api/push/public-key');
}

/** Throws ApiRequestError(404) when this device is unknown to the server. */
export function fetchPushPrefs(endpoint: string): Promise<{ prefs: PushPrefs }> {
  return getJson('/api/push/subscription', { endpoint });
}

export function postPushSubscription(body: {
  subscription: PushSubscriptionKeys;
  prefs: Partial<PushPrefs>;
}): Promise<{ subscribed: boolean; prefs?: PushPrefs }> {
  return postJson('/api/push/subscription', body);
}

export function sessionsEventUrl(options: {
  agent?: string | undefined;
  project?: string | undefined;
  following?: '1' | undefined;
  status?: string | undefined;
  triage?: string | undefined;
  trigger?: string | undefined;
  approval?: string | undefined;
  q?: string | undefined;
  window?: string | undefined;
  limit?: number | undefined;
  detail?: 'feed' | 'agents' | undefined;
  mock?: 'include' | 'only' | undefined;
  metric?: string | undefined;
  results?: 'unseen' | undefined;
  sort?: SessionSort | undefined;
} = {}): string {
  const url = new URL(daemonUrl('/sessions/events'), location.origin);
  if (options.agent !== undefined) url.searchParams.set('agent', options.agent);
  if (options.project !== undefined) url.searchParams.set('project', options.project);
  if (options.following !== undefined) url.searchParams.set('following', options.following);
  if (options.status !== undefined) url.searchParams.set('status', options.status);
  if (options.triage !== undefined) url.searchParams.set('triage', options.triage);
  if (options.trigger !== undefined) url.searchParams.set('trigger', options.trigger);
  if (options.approval !== undefined) url.searchParams.set('approval', options.approval);
  if (options.q !== undefined) url.searchParams.set('q', options.q);
  if (options.window !== undefined) url.searchParams.set('window', options.window);
  if (options.limit !== undefined) url.searchParams.set('limit', String(options.limit));
  if (options.detail !== undefined) url.searchParams.set('detail', options.detail);
  if (options.mock !== undefined) url.searchParams.set('mock', options.mock);
  if (options.metric !== undefined) url.searchParams.set('metric', options.metric);
  if (options.results !== undefined) url.searchParams.set('results', options.results);
  if (options.sort !== undefined) url.searchParams.set('sort', options.sort);
  return url.toString();
}
