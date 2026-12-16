import type { ApprovalActionFailure } from "../../session/approval-action-failure";
import type { ActiveTiming } from '../../session/timing';
import type { AnswerBlock } from '../../shared/answer-blocks';
import type { ActiveContextUsage, ReviewEscalation, SessionTrigger } from "../../session/types";
import type { SessionTimingSummary } from "../../session/timing";
import type { DescendantActivity, DescendantBreadcrumb, DescendantReport, ImportantDescendantEvent, ImportantDescendantKind, ImportantDescendantSummary, VerifyCandidateSummary } from '../../session/important-descendants';

export type { SessionTrigger, SessionTimingSummary };

export interface RunRequest {
  agent: string;
  project?: string;
  prompt?: string;
  model?: string;
  timeout?: number;
  maxSteps?: number;
  sessionId?: string;
  /** Best-effort caller report; not an authentication claim. */
  reportedSurface?: 'web_ui';
}

export interface RunResponse {
  success: true;
  sessionId?: string;
  result: {
    text: string;
    finishReason?: string;
    duration: number;
    tokens?: { input: number; output: number };
    toolCalls: number;
  };
}

export interface ExpiredApproval {
  sessionId: string;
  agentId: string;
  agentName: string;
  prompt?: string;
  expiresAt: number;
  suspendedAt?: number;
  channelMessage?: { type?: string; channel?: string; ts?: string; actionTs?: string; url?: string };
}

export type ApprovalSummaryStatus = 'pending' | 'approved' | 'rejected' | 'commented' | 'expired' | 'errored';
export const APPROVAL_LIST_DEFAULT_DAYS = 30;

export interface ApprovalSummary {
  sessionId: string;
  agentId: string;
  agentName: string;
  agentDescription?: string;
  agentFilePath?: string;
  status: ApprovalSummaryStatus;
  sessionStatus: string;
  prompt?: string;
  summary?: string;
  /** What a yes does, in the agent's plain words. */
  onApprove?: string;
  risk?: string;
  /** The gate offers a pick-among-options menu; one-tap approve is not enough. */
  hasOptions?: boolean;
  /** The gate needs revision guidance after strict automated review exhausted. */
  needsRevisionGuidance?: boolean;
  /** Which look this is for the reviewer: one more than the earlier gates in
   *  this session a human answered with a comment. Omitted on round one. */
  round?: number;
  suspendedAt?: number;
  expiresAt?: number;
  createdAt?: number;
  decisionAt?: number;
  decisionStatus?: string;
  decisionComment?: string;
  decisionReviewer?: string;
  resumeToken?: string;
  /** The page where this gate is best answered when it is not the session
   *  log: a change set's review page. Absent for ordinary runs. */
  reviewHref?: string;
  errorCause?: string;
  errorSubject?: string;
  errorCauseSource?: string;
  errorCode?: string;
  errorMessage?: string;
  /** Resume the parent by retrying its interrupted delegated child. */
  cascadeRetryable?: boolean;
  channelMessage?: { type?: string; channel?: string; ts?: string; actionTs?: string; url?: string };
  channels?: {
    slack?: Array<{ channel: string; ts: string; channelId?: string; events: Array<'approval' | 'completion' | 'failure'> }>;
  };
}

export interface SessionSummary {
  sessionId: string;
  parentSessionId?: string;
  agent: {
    id: string;
    name: string;
    description?: string;
    filePath?: string;
    /** A delegated child run; listed only when the caller asks for subagents. */
    isSubAgent?: boolean;
    /**
     * Path relative to the served scope, present only when this session's
     * agent is still one of the project's loaded agents. Clients must use
     * this value, rather than the persisted absolute file path, to start a
     * fresh run through POST /api/run.
     */
    runPath?: string;
  };
  status: string;
  /** Successful report_outcome verdict. Absent historical rows read complete. */
  outcome?: 'complete' | 'idle';
  trigger: SessionTrigger;
  createdAt: number;
  updatedAt: number;
  timing?: ActiveTiming;
  errorCause?: string;
  errorSubject?: string;
  errorCauseSource?: string;
  errorCode?: string;
  errorMessage?: string;
  /** Reviewer discarded this ended failed run; needs-attention surfaces skip it. */
  dismissedAt?: number;
  /** Reviewer opened this ended run's page; "results you haven't seen" skips it. */
  reviewedAt?: number;
  /** Business results the run recorded (record_metric), newest first. Present
   *  on feed-detail rows and whenever a metric/results filter is applied. */
  results?: SessionResult[];
  mock?: boolean;
  /** Suspended parent parked on a running delegated child: the run is live, work
   *  is in a subagent, so surfaces render it "running · subagent" rather than the
   *  bare "suspended" that means "waiting on you". */
  subagentActive?: boolean;
  /** Present on session-list rows only when the caller requests feed detail. */
  finalResponse?: string;
  /** Why this session exists when it is an AgentUse-owned internal workflow. */
  purpose?: SessionPurpose;
}

/** One record_metric fact a run wrote, as the sessions list shows it. */
export interface SessionResult {
  metric: string;
  count?: number;
  value?: number;
  unit?: string;
  note?: string;
  /** Epoch ms of the record's last write. */
  at: number;
}

export type SessionPurpose = {
  kind: 'agent-revision';
  /** Absent when the revision was started from the agent page without a run. */
  originSessionId?: string;
  targetAgentName: string;
} | {
  /** A multi-file change set: the successor to drafts and revisions. */
  kind: 'changeset';
  mode: 'create' | 'revise';
  /** Revise only: the agent the change set is about. */
  targetAgentName?: string;
  /** The review page for this change set. */
  href: string;
};

export interface SessionStatusInfo {
  sessionId: string;
  sessionStatus: string;
  createdAt?: number;
  updatedAt?: number;
  model?: string;
  agent: {
    id: string;
    name: string;
    description?: string;
    filePath?: string;
  };
  errorCause?: string;
  errorSubject?: string;
  errorCauseSource?: string;
  errorCode?: string;
  errorMessage?: string;
  mock?: boolean;
}

/**
 * One attributable slice of what the model was actually sent. Layers are
 * returned in send order (system messages first, then the user turn), so the
 * diagnostic page reads top-to-bottom as the model saw it.
 *
 * Everything here is reconstructed from what a run already persists - the
 * resolved `system[]` array, the resolved instructions, and the tool snapshot -
 * so it works on sessions that ran before this page existed.
 */
/**
 * How many of an agent's stored corrections the `learnings` layer's text
 * actually carried into the run.
 *
 * `applied` is always known: with no marker it is recoverable by counting the
 * bullets in the injected block. `active` and `cap` come from the run's
 * corrections marker, so they are absent on runs recorded before that marker
 * existed. They are left absent rather than defaulted, because "10 applied" and
 * "10 of 10 applied" are different claims and only one of them is supported.
 */
export interface ContextCorrectionCounts {
  /** Injected into this run's instructions. */
  applied: number;
  /** Active corrections stored for the agent, injected and dormant together. */
  active?: number;
  /** The per-run injection cap that decided the split. */
  cap?: number;
}

export interface ContextStackLayer {
  id: string;
  kind: 'system' | 'instructions' | 'approval' | 'skills' | 'learnings' | 'prompt' | 'tools';
  label: string;
  /** Set on the `learnings` layer only: what the cap let through, and what it
   *  held back. */
  corrections?: ContextCorrectionCounts;
  /** Where this text came from, when the origin is a real file or a config
   *  switch worth naming (the agent file, a frontmatter flag, the learning store). */
  source?: string;
  /** One line on why this is in the context, for readers who did not write the runtime. */
  note?: string;
  chars: number;
  /** chars/4 heuristic, the same one the runtime's context manager uses. Never
   *  a provider-reported count - `measured` carries the real numbers. */
  estTokens: number;
  /** Full text. Omitted on the tools layer, whose weight is in `tools` instead. */
  text?: string;
}

export interface ContextToolRow {
  name: string;
  description?: string;
  /** Serialized JSON Schema the model receives for this tool. */
  schema?: string;
  chars: number;
  estTokens: number;
}

/**
 * A file the agent pulled into the context window mid-run, via a read tool.
 * Distinct from the layers above: those are the opening prompt, these arrive
 * as tool results while the run is going, and a file read twice costs its
 * tokens twice.
 */
/**
 * The text of one read, as the model received it - line numbering and all.
 * `text` may be shortened for transport; `chars` is always the real size, so
 * the weight figures stay honest even when the preview is cut.
 */
export interface ContextFileReadContent {
  chars: number;
  text: string;
  /** True when `text` is a prefix of what the model actually got. */
  truncated: boolean;
}

export interface ContextFileRead {
  /** Absolute path when known, otherwise the best label the tool input gives. */
  path: string;
  /** Which tool pulled it in, e.g. `tools__filesystem_read`. */
  tool: string;
  /** How many times this run read it. Repeats each cost context again. */
  reads: number;
  /** Characters that actually entered the context, summed over every read. */
  chars: number;
  estTokens: number;
  /** Set when the tool truncated the file: the full size it was cut down from. */
  truncatedFrom?: number;
  firstReadAt?: number;
  /**
   * What the model received, one entry per read, in read order. Omitted
   * entirely once the payload budget is spent; `reads` may exceed its length
   * when a file was read more times than the page will show.
   */
  content?: ContextFileReadContent[];
}

/**
 * One tool's activity for this run: how often it ran, how often it failed, and
 * how much window its results took. Counted from the session's tool parts, so
 * it is the whole run rather than however much log a page has loaded.
 *
 * Calls and result size are worth seeing together but are not the same story:
 * a tool called twice can return more text than one called twenty times, and
 * it is the characters, not the calls, that occupy the context.
 */
/**
 * One call of one tool: what it was asked to do, and how much its result
 * added. A tool's total says it was expensive; this says which call made it
 * so, which is usually the thing worth changing.
 */
export interface ContextToolCallDetail {
  /** The command, path, or argument that identifies this call. */
  label: string;
  chars: number;
  estTokens: number;
  status: 'ok' | 'failed' | 'pending';
}

export interface ContextToolResultStat {
  tool: string;
  /** Completed calls. */
  calls: number;
  /** Calls that errored. They return no result text, so they add no `chars`. */
  failed: number;
  /**
   * Calls still in flight - running, or parked on an approval gate. They have
   * no result yet, so they add no `chars`, but a suspended run's pending call
   * is often the most interesting row on the page.
   */
  pending: number;
  chars: number;
  estTokens: number;
  /**
   * True for the read tools, whose result text is itemised as `fileReads`
   * instead. Their `chars` are excluded from `traffic.toolResultChars` so the
   * two are never counted twice.
   */
  countedAsFiles?: boolean;
  /**
   * The individual calls, heaviest first. Capped, so `calls` can exceed its
   * length on a tool called very often.
   */
  callDetails?: ContextToolCallDetail[];
}

export interface SessionContextPayload {
  sessionId: string;
  model?: string;
  agent: {
    id: string;
    name: string;
    filePath?: string;
  };
  createdAt?: number;
  layers: ContextStackLayer[];
  tools: ContextToolRow[];
  /** Files read during the run, heaviest first. Empty when the run read none. */
  fileReads: ContextFileRead[];
  /**
   * What the run added to the window as it went: the model's own words and
   * tool arguments, and the results its tools returned. Read-tool results are
   * not included here - they are itemised as `fileReads`.
   */
  traffic: {
    outputChars: number;
    outputEstTokens: number;
    toolResultChars: number;
    toolResultEstTokens: number;
    /** Per tool, heaviest first. Sums to `toolResultChars`. */
    toolResults: ContextToolResultStat[];
  };
  totals: {
    chars: number;
    estTokens: number;
    /** Opening stack plus every mid-run file read. */
    withFileReadsEstTokens: number;
  };
  /** Provider-reported usage, when the run got far enough to report any. This
   *  is what calibrates the estimates above. */
  measured?: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
    context?: ActiveContextUsage;
  };
  /** True when the run compacted, meaning the live window no longer matches
   *  the opening stack shown here. */
  compacted?: boolean;
}

export interface ChildSessionSummary {
  sessionId: string;
  agent: {
    id: string;
    name: string;
    description?: string;
    filePath?: string;
  };
  status: string;
  trigger: SessionTrigger;
  createdAt: number;
  updatedAt: number;
  timing?: ActiveTiming;
  errorCause?: string;
  errorSubject?: string;
  errorCauseSource?: string;
  errorCode?: string;
  errorMessage?: string;
  /** Newest tool step, present only while the child is still executing. */
  activity?: DescendantActivity;
  /** Terminal report declared by this child, independent of its agent role. */
  report?: DescendantReport;
}

export interface SessionTokenUsage {
  input: number;
  cachedInput: number;
  output: number;
  context?: ActiveContextUsage;
}

/** Where the coding agent chat beside a run stands, as its hooks report it. */
export type RunChatState = 'working' | 'done' | 'needs-you';

export interface RunChatStatus {
  state: RunChatState;
  /** The first line of the coding agent's last reply, once it is done. */
  message?: string;
  /** Epoch ms of the report. */
  at: number;
  /** The run's agent, for lists that show chats away from their run. */
  agentName?: string;
  /** The coding agent in the chat: "Claude", "Codex" or "Pi". Missing means Claude, from an app before Codex and Pi. */
  client?: string;
}

/** A coding agent chat beside a run, for the home page. */
export interface RunChatSummary extends RunChatStatus {
  project: string;
  sessionId: string;
}

/** A coding agent seen working on a run through its AgentUse tool calls. Unlike the
 *  Mac app's chat there is no "done": only what it last did, and when. */
export interface CodingAgentActivity {
  /** "Codex", "Claude Code", or the client's own name. */
  client: string;
  /** What it last did, e.g. "Read the run". */
  action: string;
  /** Epoch ms of that call. */
  at: number;
  agentName?: string;
}

export interface CodingAgentActivitySummary extends CodingAgentActivity {
  project: string;
  sessionId: string;
}

export interface ApprovalPageInfo {
  executionBudget?: import('../../runner/execution-budget').ExecutionBudgetState;
  sessionId: string;
  sessionStatus: string;
  approvalKind?: 'await_human' | 'tool_approval';
  toolApproval?: {
    approvalId: string;
    toolCallId: string;
    toolName: string;
    canonicalInput: string;
    canonicalInputDigest: string;
    signedRawInput: string;
    signedRawInputDigest: string;
    signature?: string;
  };
  /** Resolved project id, stamped by the serve daemon on session lookups so
   *  clients without ?project= in the URL can address project-scoped
   *  endpoints (e.g. "Run new session" on a multi-project daemon). */
  project?: string;
  /** Absolute directory watched by serve for this project's agent files. */
  projectPath?: string;
  createdAt?: number;
  model?: string;
  agent: {
    id: string;
    name: string;
    filePath?: string;
    /**
     * Path relative to the served scope (AgentSummary.runPath), stamped by the
     * serve daemon when the agent file is one of the project's loaded agents.
     * Lets the session page link to that agent's detail hub. Absent for agents
     * outside the served scope (e.g. a run started from elsewhere).
     */
    runPath?: string;
    description?: string;
  };
  learning?: {
    capture: boolean;
    apply: boolean;
  };
  prompt?: string;
  /** The per-run instruction the session was started with (CLI args / the "run
   *  with custom instruction" composer), appended to the agent's own body. */
  additionalInstruction?: string;
  /** The model the run was explicitly started on, when it overrode the agent's. */
  runModel?: string;
  /** The agent file changed after this run saved its copy. Computed on every
   *  read, outside the approval-info cache, since the file can change while the
   *  session does not. */
  agentUpdate?: {
    changes: string[];
    /** Hash of the file as it is now, so a later edit reads as a new change. */
    version: string;
  };
  summary?: string;
  draft?: string;
  changes?: ApprovalChange[];
  reference?: ApprovalReference;
  options?: ApprovalOption[];
  draftUrl?: string;
  artifactUrl?: string;
  context?: string;
  risk?: string;
  /** Strict automated review exhausted; approval stays blocked while the reviewer guides another revision. */
  reviewEscalation?: ReviewEscalation;
  surface?: string;
  approvalUrl?: string;
  currentResumeToken?: string;
  expiresAt?: number;
  suspendedAt?: number;
  channelMessage?: {
    type?: string;
    channel?: string;
    ts?: string;
    actionTs?: string;
    url?: string;
  };
  decision?: unknown;
  errorCause?: string;
  errorSubject?: string;
  errorCauseSource?: string;
  errorCode?: string;
  /** `startup` when the run failed before it began (env, MCP, plugins). */
  errorPhase?: string;
  errorMessage?: string;
  /** Why the last decision on the still-open gate did not take effect. */
  actionFailure?: ApprovalActionFailure;
  /** Resume the parent by retrying its interrupted delegated child. */
  cascadeRetryable?: boolean;
  /** Reviewer discarded this ended failed run (see SessionSummary.dismissedAt). */
  dismissedAt?: number;
  /** True when an ended (error/completed) session can be rolled back to its
   *  suspended approval gate for a manual retry (POST /sessions/:id/reopen). */
  reopenable?: boolean;
  /** A step the person approved already ran in this run or a helper's, so redoing the run could repeat it. */
  approvedStepRan?: boolean;
  childSessions?: ChildSessionSummary[];
  /** Important sessions at any depth, plus context-only bridge ancestors. The
   * direct-child field above is intentionally retained for API compatibility. */
  importantDescendants?: ImportantDescendantSummary[];
  /** Verification markers with no real Judge child session. These remain
   * events owned by the session that ran verification, never synthetic sessions. */
  importantDescendantEvents?: ImportantDescendantEvent[];
  /** The delegated leaf that actually raised this gate, when surfaced at a manager
   *  root via the subagent approval cascade. The gate is addressed at sessionId
   *  (the root) but labeled with this leaf. */
  originAgent?: {
    id: string;
    name: string;
    filePath?: string;
    description?: string;
  };
  /** True when this page is a delegated child viewed directly: approval happens at
   *  the root (rootSessionId), so the child page shows no decision controls. */
  viewOnly?: boolean;
  rootSessionId?: string;
  /** The immediate parent (manager) of a delegated child: id, agent name, and a
   *  tokenized link, so the child page can render a breadcrumb back to it. */
  parentSessionId?: string;
  parentAgentName?: string;
  parentHref?: string;
  /** What the Claude chat beside this run in the Mac app last reported. */
  chat?: RunChatStatus;
  /** Coding agents that worked on this run through AgentUse's tools, newest first. */
  codingAgents?: CodingAgentActivity[];
  tokenUsage?: SessionTokenUsage;
  /** Wall time split so human review latency is not reported as execution. */
  timing?: SessionTimingSummary;
  logs?: ApprovalLogEntry[];
  /** True when the run was started with --mock (tool outputs are LLM-generated). */
  mock?: boolean;
}

/** Severity carried by `type: 'log'` entries (operational logger output). */
export type LogEntryLevel = 'debug' | 'info' | 'warn' | 'error' | 'system';

export interface ApprovalLogEntry {
  id: string;
  type: string;
  tool?: string;
  /** Tool-call id of a `type: 'tool'` entry (matches a log entry's `toolId`). */
  callId?: string;
  /** Parent code_exec call id for a tool invoked inside Code Mode. */
  parentCallId?: string;
  /** On a `type: 'log'` entry: the tool call this line is about, so the session
   *  view can nest it under the matching tool entry instead of the flat stream. */
  toolId?: string;
  status?: string;
  /** Set on `type: 'log'` entries to drive level styling and the debug toggle. */
  level?: LogEntryLevel;
  title: string;
  message?: string;
  time?: number;
  /** On a `type: 'corrections'` entry: how many stored corrections the run
   *  injected, how many were active, and the cap that decided the split. The
   *  row is worded client-side, so these travel as numbers rather than a
   *  sentence — the session log and the result verdict phrase them differently
   *  and would otherwise need the server to compose both. */
  applied?: number;
  active?: number;
  cap?: number;
  subagentSession?: LogSubagentSession;
  details?: ApprovalLogDetails;
  /** On a `type: 'verify'` entry: the structured verdict, so the judge row and
   *  the hoisted judge panel can show per-candidate results instead of the
   *  one-line title/message the marker was reduced to. */
  verify?: LogVerifySummary;
}

export interface LogVerifySummary {
  verdict: 'pass' | 'fail' | 'error' | 'skipped';
  attempt: number;
  maxAttempts: number;
  judge?: string;
  critique?: string;
  candidates?: VerifyCandidateSummary[];
}

export interface LogSubagentSession extends ChildSessionSummary {
  /** Fallback card for a subagent tool call whose durable child record is not
   * available yet (or was never created by an older runtime). */
  synthetic?: boolean;
  href?: string;
  command: string;
  displayStatus: string;
  parentSessionId?: string;
  depth?: number;
  breadcrumb?: DescendantBreadcrumb[];
  durationMs?: number;
  kinds?: ImportantDescendantKind[];
  important?: boolean;
  phase?: 'revising' | 'awaiting-approval';
  label?: string;
  gateLabel?: string;
  attemptLabel?: string;
  /** Judge children: 0-based attempt, and the verdict its parent's verify
   *  marker recorded for it. */
  attempt?: number;
  lastAttempt?: number;
  verdict?: 'pass' | 'fail' | 'error' | 'skipped';
  critique?: string;
  candidates?: VerifyCandidateSummary[];
  maxAttempts?: number;
  report?: DescendantReport;
  events?: LogSubagentEvent[];
  children?: LogSubagentSession[];
}

export type LogSubagentEvent = ImportantDescendantEvent & {
  href?: string;
  displayStatus: string;
};

/** One discrete action executed on approval: verbatim content, no rationale. */
export interface ApprovalChange {
  label?: string;
  content: string;
  /** Exact business content shown prominently when `content` is a command. */
  displayContent?: string;
  /** A multi-post submission (a thread), one entry per post in order. When
   *  present, `displayContent` holds the same posts joined for text surfaces. */
  displayParts?: string[];
  /** External media that belongs to this exact action and should be previewed
   *  inline in the approval card. */
  mediaUrls?: string[];
  optionId?: string;
}

/** The original item an approval's action responds to (post, message, document). */
export interface ApprovalReference {
  label?: string;
  author?: string;
  title?: string;
  url?: string;
  excerpt?: string;
}

/** One selectable alternative on a pick-among-options approval gate. */
export interface ApprovalOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface ToolTokenUsage {
  /** Provider input tokens for the model step, including cached reads. */
  input: number;
  output: number;
  cachedInput: number;
  /** Tool calls emitted by the same model step and sharing these counters. */
  sharedCalls?: number;
}

export interface ApprovalLogDetails {
  resumeToken?: string;
  /** Strict automated review exhausted; this gate accepts revision guidance or stop, not approval. */
  reviewEscalation?: ReviewEscalation;
  toolApproval?: {
    approvalId: string;
    toolName: string;
    canonicalInput: string;
    canonicalInputDigest?: string;
    signedRawInput: string;
    signedRawInputDigest?: string;
    signature?: string;
  };
  prompt?: string;
  /** Model-declared goal of this call (the injected `intent` parameter), shown
   *  as the tool row's primary label with the tool chip demoted to metadata. */
  intent?: string;
  /** Earlier failed call this tool call declares it is trying to recover. */
  recoversCallId?: string;
  /** Later successful call that recovered this failed call. */
  recoveredByCallId?: string;
  /** Relationship was inferred from an immediate corrected retry. */
  recoveryInferred?: boolean;
  input?: string;
  output?: string;
  /**
   * Bounded tail of a tool call that is still running (bash today), refreshed
   * as it prints and replaced by `output` once the call finishes. Never part of
   * the model's view of the run.
   */
  liveOutput?: string;
  tokenUsage?: ToolTokenUsage;
  returnedBytes?: number;
  contextAddedTokens?: number;
  responseMetadata?: import('../../telemetry/response-metadata').ResponseMetadata;
  requestFingerprint?: import('../../telemetry/request-fingerprint').RequestFingerprint;
  modelStepId?: string;
  /** At-a-glance blocks the agent composed for this gate (`blocks` on await_human). */
  blocks?: AnswerBlock[];
  /** What each answer does, and what to look at first (`on_approve`, `on_reject`, `check_first` on await_human). */
  onApprove?: string;
  onReject?: string;
  checkFirst?: string;
  summary?: string;
  context?: string;
  risk?: string;
  draft?: string;
  changes?: ApprovalChange[];
  reference?: ApprovalReference;
  options?: ApprovalOption[];
  draftUrl?: string;
  artifactUrl?: string;
  /** Project-root-relative paths to local file artifacts, viewable via /sessions/:id/artifacts/*. */
  artifactPaths?: string[];
  /** What opening the first artifact path shows, in the agent's words. */
  artifactTitle?: string;
  /** Gate-time snapshots of media the gate referenced (explicit or mentioned in
   *  payload prose). Served via /sessions/:id/artifacts/<path>?snap=<hash>, so
   *  the reviewer sees the exact bytes the approval covers even if the live
   *  file changed since. */
  artifactSnapshots?: Array<{ path: string; hash: string; ext: string; bytes?: number }>;
  /** Session-storage-relative full tool output artifact, viewable via /sessions/:id/tool-artifacts/*. */
  toolOutputArtifact?: {
    path: string;
    bytes?: number;
    originalChars?: number;
  };
  /**
   * A completed sub-agent call's result, as the child declared it: the run's
   * verdict, what it produced, and its report body. Rendered in the parent's
   * row so a manager's log reads on its own, instead of forcing a click into
   * the child session to find out what came back.
   */
  subagentResult?: {
    /** One-line verdict from the child's complete or idle outcome. */
    headline?: string;
    /** Set instead of `headline` when the child declared itself blocked. */
    incomplete?: string;
    /** The child checked and found nothing to do. */
    idle?: true;
    /** Paths and URLs the child produced or changed. */
    artifacts?: string[];
    /** The report body, verdict line already stripped. Markdown. */
    body?: string;
  };
  /**
   * The run's own verdict and report, as delivered through `report_outcome`.
   * That call IS the run's answer, not a step of the work,
   * so the row renders this inline instead of leaving the report one expand
   * click deep inside a JSON input dump. The raw input/output stay behind the
   * toggle.
   */
  runOutcome?: {
    kind: 'complete' | 'idle' | 'incomplete';
    /** One-line verdict: `headline`, or a legacy incomplete call's `reason`. */
    headline: string;
    /**
     * The report body as the runtime composed it — the attached `details`
     * merged with any prose the agent streamed alongside it, verdict line
     * already stripped. Markdown.
     */
    body?: string;
    /** At-a-glance blocks drawn above `body`; the body no longer repeats them. */
    blocks?: AnswerBlock[];
    /** Paths and URLs the run produced or changed. */
    artifacts?: string[];
  };
  /** The pre-review verdict that immediately preceded this gate: which
   *  candidate the judge failed, why, and how much redo budget is left. Set on
   *  the leaf's own gate and on the manager's bookmark entry when the gate
   *  cascaded up. */
  judge?: LogVerifySummary & {
    /** The judge child session that produced it. */
    sessionId?: string;
    /** Tokenized link to that session, resolved by the serve layer. */
    sessionHref?: string;
    /** When the latest marker is `skipped`, the last verdict the judge did
     *  give, so the card can still show per-candidate marks (as stale when
     *  the text moved on). */
    previous?: LogVerifySummary;
  };
  /** A deliverable saved by `tools__artifact_save`, rendered as a viewable tile linking to the artifact. */
  savedArtifact?: {
    url: string;
    /** Project-root-relative path, viewable via /sessions/:id/artifacts/*. */
    path: string;
    title?: string;
    group?: string;
  };
  decisionStatus?: string;
  decisionComment?: string;
  /** Option id the reviewer selected, when the gate offered options. */
  decisionChoice?: string;
  decisionReviewer?: string;
  /** The comment came from a coding agent (Claude Code, Codex), not the reviewer. */
  decisionFromChat?: boolean;
  errorMessage?: string;
}

export interface AgentSummary {
  projectId: string;
  /**
   * Path relative to the project root. Drives the tree layout and the
   * `?agent=` session filter. NOTE: not necessarily what POST /run accepts when
   * the served scope differs from the project root, use `runPath` for that.
   */
  path: string;
  /**
   * Path relative to the served scope, i.e. the exact `agent` value POST /run
   * resolves (resolve(scopeRoot, runPath)). Equals `path` when scope === root.
   */
  runPath: string;
  name: string;
  description?: string;
  model: string;
  /** Raw schedule expression when the agent declares one. */
  schedule?: string;
  /** Human-readable form of `schedule` (e.g. "Every 5 minutes"). */
  scheduleHuman?: string;
  /** Runtime state of the declared schedule; false when locally paused. */
  scheduleEnabled?: boolean;
  /**
   * Free-form frontmatter `metadata:`. Opaque to the daemon, passed through so
   * the UI can surface it (selectable column, detail list). Omitted when the
   * agent declares none.
   */
  metadata?: Record<string, unknown>;
  /**
   * Declared relationships, all normalized to the same project-relative
   * notation as `path` so the client resolves edges by string equality.
   * Targets outside the project keep their `../` form. Omitted when empty.
   */
  subagents?: string[];
  /** Advisory cross-run ordering from frontmatter `dependsOn` (never runtime). */
  dependsOn?: string[];
  /** Shared store name when frontmatter `store` is a string; isolated (`true`) is omitted. */
  store?: string;
  /** Frontmatter `type:` when declared (currently only 'manager'). */
  type?: string;
  /** Server-computed lint findings on declared relationships (dangling/self/cycle). */
  warnings?: string[];
}

export interface Project {
  id: string;
  /** Detected project/state root. Owns .agentuse/store, sessions, env, plugins. */
  root: string;
  /** Directory used for agent discovery and relative API agent paths. */
  scopeRoot: string;
  envFile: string;
  agentFiles: string[];
}
