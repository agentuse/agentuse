import { ExecutionBudget } from '../runner/execution-budget';
import { failureLabel } from '../session/failure-label';
import { Command } from "commander";
import fs from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import * as dotenv from "dotenv";
import { getSessionStorageDir, getProjectDir, getAgentuseDataDir } from "../storage/paths";
import type { SessionInfo, Message, Part, SessionStatus } from "../session/types";
import { initStorage } from "../storage";
import { SessionManager } from "../session";
import type { SessionListSummary } from "../session/manager";
import { computeSubagentActiveIds } from "../session/subagent-active";
import { summarizeSessionTiming } from "../session/timing";
import { resolveProjectContext } from "../utils/project";
import { loadGlobalDefaults } from "../utils/global-config";
import { logger, LogLevel } from "../utils/logger";
import { parseAgent } from "../parser";
import { loadAgentForSession } from "../runner/agent-version";
import { connectMCP } from "../mcp";
import { applyResumeToolResult, restoreResumeToolResult, runAgent, prepareAgentExecution, describeErrorPart, classifyRunResult } from "../runner";
import { reconcileOrphanedSessions } from "../runner/resume";
import { backfillBlockers, type BackfillEntry } from "../session/blocker-backfill";
import { describeLearningOutcome, effectiveCap, saveManualLearning, type LearningSource } from "../learning";
import { daemonRequestHeaders, daemonResponseError, findServerForProject, serverBaseUrl } from "../utils/server-registry";
import { formatCompactDuration } from "../utils/duration";
import { isExecutingSessionStatus, sessionOutcome } from "../session/status";
import { truncate as truncateText, truncateEnd } from "../tools/tool-output-limits";
import { toErrorMessage } from "../utils/error-message";
import { stripAgentExtension } from "../utils/agent-name";
import { extractToolIntent, extractToolRecovery, withoutToolIntent } from "../runner/tool-intent";
import { resolveToolRecoveryLinks } from "../runner/tool-recovery";

interface SessionSummary {
  id: string;
  agentId: string;
  agentName: string;
  created: Date;
  updated?: Date;
  isSubAgent: boolean;
  parentSessionID?: string;
  dirPath: string;
  projectRoot: string;
  status?: SessionStatus;
  errorCause?: string;
  errorSubject?: string;
  errorCauseSource?: string;
  errorCode?: string;
  errorMessage?: string;
  /** Suspended parent parked on a running delegated child; renders as
   *  "running · subagent" rather than bare "suspended". Derived at list time. */
  subagentActive?: boolean;
  /** Run under --mock/--mock-gated: some or all tool results were fabricated. */
  mock?: boolean;
}

interface SessionScope {
  kind: "project" | "all";
  projectRoot?: string;
}

interface SessionMatch {
  summary: SessionSummary;
  allSearchMatch: boolean;
}

interface ResumeExecutionContext {
  cwd: string;
  projectContext: {
    projectRoot: string;
    stateRoot: string;
    envFile: string;
    pluginDirs: string[];
  };
}

/**
 * Compute agent ID from file path and project root
 * Used for migrating old sessions that don't have agent.id
 */
function computeAgentId(filePath: string | undefined, projectRoot: string, agentName: string): string {
  if (filePath) {
    return stripAgentExtension(path.relative(projectRoot, filePath));
  }
  return agentName;
}

export function resolveResumeExecutionContext(
  session: SessionInfo,
  stateRoot: string,
  options: { directory?: string },
  fallbackCwd: string
): ResumeExecutionContext {
  const cwd = options.directory
    ? path.resolve(options.directory)
    : session.project.cwd || fallbackCwd;
  const executionContext = resolveProjectContext(cwd);

  return {
    cwd,
    projectContext: {
      ...executionContext,
      // Persisted session project.root is the storage/identity root. Keep it
      // separate from the cwd-derived execution root used for env/plugins/tools.
      stateRoot,
    },
  };
}

function summaryFromIndex(entry: SessionListSummary, sessionDir: string, fallbackProjectRoot: string): SessionSummary {
  const projectRoot = entry.projectRoot || fallbackProjectRoot;
  return {
    id: entry.sessionId,
    // Sessions written before agent.id existed are indexed without one.
    agentId: entry.agent.id ?? computeAgentId(entry.agent.filePath, projectRoot, entry.agent.name),
    agentName: entry.agent.name,
    created: new Date(entry.createdAt),
    updated: new Date(entry.updatedAt),
    isSubAgent: entry.agent.isSubAgent,
    ...(entry.parentSessionId && { parentSessionID: entry.parentSessionId }),
    dirPath: path.join(sessionDir, entry.path),
    projectRoot,
    status: entry.status,
    ...(entry.error?.cause && { errorCause: entry.error.cause }),
    ...(entry.error?.subject && { errorSubject: entry.error.subject }),
    ...(entry.error?.causeSource && { errorCauseSource: entry.error.causeSource }),
    ...(entry.error?.code && { errorCode: entry.error.code }),
    ...(entry.error?.message && { errorMessage: entry.error.message }),
    ...(entry.mock && { mock: true }),
  };
}

/**
 * List a project's sessions from the durable session index (the same catalog
 * the Web UI reads), rather than re-walking the store and reading every
 * session.json. The index self-heals: a missing or dirty one is rebuilt once
 * from the files, which stay the source of truth.
 */
async function listSessions(projectRoot: string): Promise<SessionSummary[]> {
  const sessionDir = await getSessionStorageDir(projectRoot);
  if (!existsSync(sessionDir)) return [];
  await initStorage(projectRoot);
  const summaries = await new SessionManager().listSessionSummaries({ includeSubagents: true });
  return summaries.map((entry) => summaryFromIndex(entry, sessionDir, projectRoot));
}

/**
 * Every project's sessions. Storage is per project and addressed by a digest of
 * the project root, so each stored project is resolved back to its root (from
 * any one session in it) and then listed through the same index-backed path.
 * A project whose root no longer digests to the directory it lives in is
 * skipped rather than pointed at someone else's storage.
 */
async function listAllProjectSessions(): Promise<SessionSummary[]> {
  const projectsDir = path.join(getAgentuseDataDir(), "project");
  const projectEntries = await fs.readdir(projectsDir, { withFileTypes: true }).catch(() => []);

  const sessionDirs = projectEntries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(projectsDir, entry.name, "session"));

  const resolved = await Promise.all(sessionDirs.map(async (sessionDir) => {
    const root = await readAnyProjectRoot(sessionDir);
    // Only trust the root when it still addresses this very directory: a
    // digest that has moved would point the listing at someone else's storage.
    const addressable = root !== null && (await getSessionStorageDir(root)) === sessionDir;
    return { sessionDir, root, addressable };
  }));

  const sessions: SessionSummary[] = [];
  // Sequential: storage state is process-global, so one project is listed at a
  // time (the same shape `sessions reconcile --all` already uses).
  const seenRoots = new Set<string>();
  for (const entry of resolved) {
    if (entry.addressable && entry.root !== null) {
      if (seenRoots.has(entry.root)) continue;
      seenRoots.add(entry.root);
      sessions.push(...await listSessions(entry.root));
    } else {
      sessions.push(...await listLegacyStoredSessions(entry.sessionDir));
    }
  }

  sessions.sort((a, b) => b.created.getTime() - a.created.getTime());
  return sessions;
}

/**
 * The project root recorded by any one session in a storage directory. Reads at
 * most one session.json: every session in the directory shares the root.
 */
async function readAnyProjectRoot(sessionDir: string): Promise<string | null> {
  for (const dirPath of await topLevelSessionDirs(sessionDir)) {
    const session = await readSessionJson(dirPath);
    const root = session?.project?.root;
    if (typeof root === "string" && root.length > 0) return root;
  }
  return null;
}

async function topLevelSessionDirs(sessionDir: string): Promise<string[]> {
  const entries = await fs.readdir(sessionDir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && entry.name !== ".index")
    .map((entry) => path.join(sessionDir, entry.name));
}

async function readSessionJson(dirPath: string): Promise<SessionInfo | null> {
  try {
    return JSON.parse(await fs.readFile(path.join(dirPath, "session.json"), "utf-8")) as SessionInfo;
  } catch {
    // Not a session directory, or unreadable.
    return null;
  }
}

/**
 * Sessions in a storage directory that no project root addresses any more:
 * the pre-digest `project/global` directory, and projects whose root moved out
 * from under its digest. Nothing can initialize storage there, so the index is
 * out of reach and their top-level sessions are read directly. Subagents nested
 * below them are not listed; they were only ever reachable through their parent.
 */
async function listLegacyStoredSessions(sessionDir: string): Promise<SessionSummary[]> {
  const dirs = await topLevelSessionDirs(sessionDir);
  const summaries = await Promise.all(dirs.map(async (dirPath): Promise<SessionSummary | null> => {
    const session = await readSessionJson(dirPath);
    // Legacy stores predate parts of the shape; skip anything not recognizable
    // as a session rather than crashing the listing on it.
    if (!session?.id || !session.agent || !session.project || !session.time) return null;
    return {
      id: session.id,
      agentId: session.agent.id ?? computeAgentId(session.agent.filePath, session.project.root, session.agent.name),
      agentName: session.agent.name,
      created: new Date(session.time.created),
      updated: new Date(session.time.updated),
      isSubAgent: session.agent.isSubAgent,
      ...(session.parentSessionID && { parentSessionID: session.parentSessionID }),
      dirPath,
      projectRoot: session.project.root || path.basename(path.dirname(sessionDir)),
      status: session.status,
      ...(session.error?.cause && { errorCause: session.error.cause }),
      ...(session.error?.subject && { errorSubject: session.error.subject }),
      ...(session.error?.causeSource && { errorCauseSource: session.error.causeSource }),
      ...(session.error?.code && { errorCode: session.error.code }),
      ...(session.error?.message && { errorMessage: session.error.message }),
      ...(session.mock && { mock: true }),
    };
  }));
  return summaries.filter((summary): summary is SessionSummary => summary !== null);
}

/**
 * Get session details including messages and parts
 */
async function getSessionDetails(
  sessionDir: string
): Promise<{
  session: SessionInfo | null;
  messages: Array<{ message: Message; parts: Part[] }>;
}> {
  const result: {
    session: SessionInfo | null;
    messages: Array<{ message: Message; parts: Part[] }>;
  } = {
    session: null,
    messages: [],
  };

  // Read session.json
  try {
    const sessionContent = await fs.readFile(
      path.join(sessionDir, "session.json"),
      "utf-8"
    );
    // Use Partial for agent.id to handle old sessions that don't have it
    const rawSession = JSON.parse(sessionContent) as SessionInfo & { agent: { id?: string } };

    // Migrate old sessions: compute agentId if missing
    if (!rawSession.agent.id) {
      rawSession.agent.id = computeAgentId(rawSession.agent.filePath, rawSession.project.root, rawSession.agent.name);
    }
    result.session = rawSession as SessionInfo;
  } catch {
    return result;
  }

  // List message directories (ULIDs)
  const entries = await fs.readdir(sessionDir, { withFileTypes: true });
  const messageDirs = entries.filter(
    (e) => e.isDirectory() && /^[0-9A-Z]{26}$/i.test(e.name)
  );

  // Messages, and the parts within each, are read concurrently: a long session
  // is hundreds of small files, and awaiting them one at a time made `sessions
  // show` wait out the full round-trip latency per file.
  const loaded = await Promise.all(messageDirs.map(async (msgDir) => {
    const msgPath = path.join(sessionDir, msgDir.name);

    let message: Message;
    try {
      message = JSON.parse(await fs.readFile(path.join(msgPath, "message.json"), "utf-8")) as Message;
    } catch {
      return null;
    }

    const partDir = path.join(msgPath, "part");
    const partFiles = (await fs.readdir(partDir).catch(() => [] as string[]))
      .filter((partFile) => partFile.endsWith(".json"));
    const parts = (await Promise.all(partFiles.map(async (partFile) => {
      try {
        return JSON.parse(await fs.readFile(path.join(partDir, partFile), "utf-8")) as Part;
      } catch {
        // Skip invalid part files.
        return null;
      }
    }))).filter((part): part is Part => part !== null);

    return { message, parts };
  }));
  result.messages.push(...loaded.filter((entry): entry is { message: Message; parts: Part[] } => entry !== null));

  // Sort messages by created time
  result.messages.sort(
    (a, b) => a.message.time.created - b.message.time.created
  );

  return result;
}

/**
 * Format date for display
 */
function formatDate(date: Date): string {
  if (date.getTime() === 0) return "unknown";
  const now = new Date();
  const diff = now.getTime() - date.getTime();
  const days = Math.floor(diff / (1000 * 60 * 60 * 24));

  if (days === 0) {
    return date.toLocaleTimeString("en-US", {
      hour: "2-digit",
      minute: "2-digit",
    });
  } else if (days < 7) {
    return date.toLocaleDateString("en-US", {
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  } else {
    return date.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
    });
  }
}

/** Truncate string with an ellipsis, within the given width. */
function truncate(str: string, len: number): string {
  return truncateText(str, len, "…");
}

function resolveProjectOption(project?: string | boolean): string {
  if (typeof project === "string" && project.length > 0) {
    return path.resolve(project);
  }
  return process.cwd();
}

function resolveSessionScope(options?: { all?: boolean; project?: string | boolean }): SessionScope {
  if (options?.all && options.project !== undefined) {
    throw new Error("--all and --project cannot be used together");
  }

  if (options?.all) {
    return { kind: "all" };
  }

  const projectContext = resolveProjectContext(resolveProjectOption(options?.project));
  return { kind: "project", projectRoot: projectContext.projectRoot };
}

function statusLabel(status?: SessionStatus, errorCode?: string, errorCause?: string): string {
  const outcome = sessionOutcome(status, errorCode, errorCause);
  if (outcome === 'stopped' || outcome === 'timeout' || outcome === 'incomplete') return outcome;
  return outcome === 'completed'
    ? 'done'
    : status === 'preparing'
      ? 'preparing'
    : outcome === 'error'
      ? 'fail'
      : status === 'suspended'
        ? 'suspended'
        : 'running';
}

/** Display status for a summary row, folding in the "running · subagent" state
 *  (a suspended parent parked on a running delegated child) and the mock
 *  marker, so a fabricated test run never reads as a real one. */
function sessionStatusText(session: Pick<SessionSummary, 'status' | 'errorCode' | 'errorCause' | 'subagentActive' | 'mock'>): string {
  const base = session.subagentActive ? 'running · subagent' : (failureLabel(session.errorCause) ?? statusLabel(session.status, session.errorCode, session.errorCause));
  return session.mock ? `${base} · mock` : base;
}

/** Live runs (actively running, or a parent whose delegated child is running)
 *  sort ahead of everything else so in-flight work is never buried below runs
 *  that merely finished more recently. Requires subagentActive to be marked. */
function sessionLiveRank(s: SessionSummary): number {
  return (isExecutingSessionStatus(s.status) || s.subagentActive) ? 0 : 1;
}

/** Display order for the session list: live first, then most-recently-active
 *  (updatedAt), with created + id as stable tiebreaks. Exported for testing. */
export function compareSessionsForList(a: SessionSummary, b: SessionSummary): number {
  return sessionLiveRank(a) - sessionLiveRank(b)
    || (b.updated ?? b.created).getTime() - (a.updated ?? a.created).getTime()
    || b.created.getTime() - a.created.getTime()
    || a.id.localeCompare(b.id);
}

/** Annotate summaries in place with subagentActive, derived over the FULL set
 *  (parents + subagents) so a parent keeps the flag after subagents are filtered
 *  out for display. */
function markSubagentActive(sessions: SessionSummary[]): void {
  const activeIds = computeSubagentActiveIds(sessions.map((s) => ({
    sessionId: s.id,
    ...(s.parentSessionID && { parentSessionId: s.parentSessionID }),
    status: s.status ?? '',
  })));
  for (const s of sessions) {
    if (activeIds.has(s.id)) s.subagentActive = true;
  }
}

function projectLabel(projectRoot: string): string {
  if (/^[a-f0-9]{16}$/i.test(projectRoot)) return projectRoot;
  return path.basename(projectRoot) || projectRoot;
}

async function sessionsForScope(scope: SessionScope): Promise<SessionSummary[]> {
  if (scope.kind === "all") {
    return listAllProjectSessions();
  }
  return listSessions(scope.projectRoot!);
}

async function runSessionsAction(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    const message = toErrorMessage(error);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  }
}

/**
 * Format value for full display (multi-line, indented)
 */
function formatValueFull(value: unknown, indent: string = "        "): string {
  if (value === null || value === undefined) {
    return `${indent}${String(value)}`;
  }

  let str: string;
  if (typeof value === "string") {
    str = value;
  } else if (typeof value === "object") {
    try {
      str = JSON.stringify(value, null, 2);
    } catch {
      str = String(value);
    }
  } else {
    str = String(value);
  }

  // Indent each line
  return str
    .split("\n")
    .map((line) => `${indent}${line}`)
    .join("\n");
}

/**
 * Format tool name for cleaner display
 * mcp__bash__run_bash -> Bash{run_bash}
 * mcp__notion__API-post-page -> Notion{API-post-page}
 */
function formatToolName(toolName: string): string {
  // Handle MCP tools: mcp__<server>__<method>
  if (toolName.startsWith("mcp__")) {
    const parts = toolName.substring(5).split("__");
    if (parts.length >= 2) {
      const server = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
      const method = parts.slice(1).join("__");
      return `${server}{${method}}`;
    }
  }
  return toolName;
}

/**
 * Extract main input value for inline display
 */
function extractMainInput(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;

  const obj = input as Record<string, unknown>;

  // Priority order for common input fields
  const priorityFields = ["command", "query", "url", "path", "file_path", "pattern", "text", "content"];

  for (const field of priorityFields) {
    if (obj[field] && typeof obj[field] === "string") {
      return obj[field] as string;
    }
  }

  // Fallback: use first string value
  for (const value of Object.values(obj)) {
    if (typeof value === "string" && value.length < 200) {
      return value;
    }
  }

  return null;
}

/**
 * Extract output value for display (unwrap common wrapper patterns)
 */
function extractOutputValue(output: unknown): string {
  if (output === null || output === undefined) return String(output);

  if (typeof output === "string") return output;

  if (typeof output === "object") {
    const obj = output as Record<string, unknown>;

    // Common wrapper patterns
    if (obj.output && typeof obj.output === "string") {
      return obj.output;
    }
    if (obj.result && typeof obj.result === "string") {
      return obj.result;
    }
    if (obj.content && typeof obj.content === "string") {
      return obj.content;
    }

    // Fallback to JSON
    try {
      return JSON.stringify(output);
    } catch {
      return String(output);
    }
  }

  return String(output);
}

function parseToolResult(raw?: string): unknown {
  if (!raw) {
    throw new Error("Missing --tool-result JSON");
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("--tool-result must be valid JSON");
  }
}

function decisionValue(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function buildApprovalToolResult(options: {
  approve?: string | boolean;
  reject?: string | boolean;
  comment?: string;
  choice?: string;
}): unknown | null {
  const decisions = [
    options.approve !== undefined ? "approve" : null,
    options.reject !== undefined ? "reject" : null,
    options.comment !== undefined ? "comment" : null,
  ].filter(Boolean);

  if (decisions.length === 0) return null;
  if (decisions.length > 1) {
    throw new Error("Choose only one of --approve, --reject, or --comment");
  }

  const status = decisions[0]!;
  const comment = status === "approve"
    ? decisionValue(options.approve)
    : status === "reject"
      ? decisionValue(options.reject)
      : options.comment;

  return {
    status,
    ...(comment && { comment }),
    ...(options.choice !== undefined && { choice: options.choice }),
    reviewer: { username: "cli" }
  };
}

/**
 * `previous` is the session's last assistant text, read via
 * SessionManager.getLastAssistantText: it searches newest-first and skips user
 * parts, so a continuation's synthetic user turn is never quoted back to the
 * agent as its own previous output.
 */
function buildContinuationPrompt(session: SessionInfo, previous: string | undefined, prompt?: string): string {
  return [
    `Continue from previous AgentUse session ${session.id}.`,
    `Previous session status: ${session.status}.`,
    previous ? `Previous final assistant output:\n${previous}` : undefined,
    prompt?.trim()
      ? `New instruction:\n${prompt.trim()}`
      : "New instruction:\nContinue from where the previous session left off.",
  ].filter(Boolean).join("\n\n");
}

/**
 * Format tool output with truncation and line limits. Exported for testing.
 */
export function formatToolOutput(output: string, maxLen: number = 200, maxLines: number = 5): string {
  const lines = output.split("\n");
  const result: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (line.length > maxLen) {
      line = truncateEnd(line, maxLen) + `… [${output.length} chars]`;
    }
    result.push(line);

    // Limit lines in non-full mode
    if (i >= maxLines - 1 && lines.length > maxLines) {
      result.push(`... (${lines.length - maxLines} more lines)`);
      break;
    }
  }

  return result.join("\n");
}

export function createSessionsCommand(): Command {
  const sessionsCmd = new Command("sessions")
    .description("Manage AgentUse sessions")
    .action(async () => runSessionsAction(async () => {
      const projectContext = resolveProjectContext(process.cwd());
      await listSessionsCommand({ kind: "project", projectRoot: projectContext.projectRoot }, { limit: "10" });
    }));

  // Add explicit list subcommand for clarity
  sessionsCmd
    .command("list")
    .alias("ls")
    .description("List sessions")
    .option("-s, --subagents", "Include subagent sessions")
    .option("-n, --limit <n>", "Limit number of sessions to show", "10")
    .option("-j, --json", "Output as JSON")
    .option("--no-mock", "Hide mock/test runs")
    .option("--all", "Show sessions across all projects")
    .option("--project [path]", "Show sessions for a project path; defaults to the current project")
    .action(async (options: { subagents?: boolean; limit?: string; json?: boolean; mock?: boolean; all?: boolean; project?: string | boolean }) => runSessionsAction(async () => {
      const scope = resolveSessionScope(options);
      await listSessionsCommand(scope, options);
    }));

  // Add show subcommand
  sessionsCmd
    .command("show <id>")
    .description("Show session details")
    .option("-j, --json", "Output as JSON")
    .option("-f, --full", "Show full tool input/output (not truncated)")
    .option("--project [path]", "Search a project path; defaults to the current project")
    .option("--all-search", "Search all projects if the session is not in the selected project")
    .action(async (id: string, options: { json?: boolean; full?: boolean; project?: string | boolean; allSearch?: boolean }) => runSessionsAction(async () => {
      const scope = resolveSessionScope(options);
      await showSession(scope, id, options);
    }));

  sessionsCmd
    .command("resume <id>")
    .description("Resume a suspended or ended session")
    .option("--approve [comment]", "Approve a suspended approval request")
    .option("--reject [comment]", "Reject a suspended approval request with an optional comment")
    .option("--comment <comment>", "Send a reviewer comment to a suspended approval request")
    .option("--choice <id>", "Option id to approve on a pick gate (with --approve)")
    .option("--remember [instruction]", "Also save the comment (or a given instruction) as a future instruction")
    .option("--tool-result <json>", "JSON result for a suspended non-approval await_* tool (not accepted by approval gates)")
    .option("--prompt <text>", "Instruction for continuing an ended session")
    .option("--project [path]", "Search a project path; defaults to the current project")
    .option("--all-search", "Search all projects if the session is not in the selected project")
    .option("-C, --directory <path>", "Run as if agentuse was started in <path> instead of the current directory")
    .option("-d, --debug", "Enable debug logging")
    .action(async (id: string, options: {
      approve?: string | boolean;
      reject?: string | boolean;
      comment?: string;
      choice?: string;
      remember?: string | boolean;
      toolResult?: string;
      prompt?: string;
      project?: string | boolean;
      allSearch?: boolean;
      directory?: string;
      debug?: boolean;
    }) => runSessionsAction(async () => {
      await resumeSession(id, options);
    }));

  sessionsCmd
    .command("stop <id>")
    .alias("cancel")
    .description("Stop a running or suspended session and its subagent children. A session suspended on an approval gate is rejected instead (so the agent records the decision); pass --force to hard-stop without rejecting")
    .option("--reason <text>", "Reason recorded on the stopped session (also used as the reject comment)")
    .option("--force", "Hard-stop without delivering a reject decision to a pending approval gate")
    .option("--project [path]", "Search a project path; defaults to the current project")
    .option("--all-search", "Search all projects if the session is not in the selected project")
    .action(async (id: string, options: { reason?: string; force?: boolean; project?: string | boolean; allSearch?: boolean }) => runSessionsAction(async () => {
      const scope = resolveSessionScope(options);
      await stopSession(scope, id, options);
    }));

  sessionsCmd
    .command("reconcile")
    .description("Settle sessions still marked 'running' whose process is gone. serve does this at startup but only looks back 30 days, so anything older stays stuck forever; this sweeps as far back as you ask")
    .option("--lookback <spec>", "How far back to scan: a day count, or 'all'", "all")
    .option("--dry-run", "Report what would be settled without writing")
    .option("-j, --json", "Output as JSON")
    .option("--all", "Sweep every project")
    .option("--project [path]", "Sweep a project path; defaults to the current project")
    .action(async (options: { lookback?: string; dryRun?: boolean; json?: boolean; all?: boolean; project?: string | boolean }) => runSessionsAction(async () => {
      const scope = resolveSessionScope(options);
      await reconcileSessionsCommand(scope, options);
    }));

  sessionsCmd
    .command("backfill-blockers")
    .description("Give older incomplete runs a blocker so they group like new ones, and dismiss failures too old to act on. Adds fields only; status and messages are never rewritten")
    .option("--days <n>", "Backfill failures last touched within this many days; dismiss older ones", "14")
    .option("--dry-run", "Report what would change without writing")
    .option("-j, --json", "Output as JSON")
    .option("--all", "Sweep every project")
    .option("--project [path]", "Sweep a project path; defaults to the current project")
    .action(async (options: { days?: string; dryRun?: boolean; json?: boolean; all?: boolean; project?: string | boolean }) => runSessionsAction(async () => {
      const scope = resolveSessionScope(options);
      await backfillBlockersCommand(scope, options);
    }));

  // Add path subcommand to show storage location
  sessionsCmd
    .command("path")
    .description("Show session storage path")
    .option("--project [path]", "Show storage path for a project path; defaults to the current project")
    .action(async (options: { project?: string | boolean }) => runSessionsAction(async () => {
      const projectContext = resolveProjectContext(resolveProjectOption(options.project));
      const projectDir = await getProjectDir(projectContext.projectRoot);
      const sessionDir = await getSessionStorageDir(projectContext.projectRoot);

      process.stdout.write(`Project:     ${projectContext.projectRoot}\n`);
      process.stdout.write(`Project dir: ${projectDir}\n`);
      process.stdout.write(`Sessions:    ${sessionDir}\n`);
    }));

  return sessionsCmd;
}

async function backfillBlockersCommand(
  scope: SessionScope,
  options: { days?: string; dryRun?: boolean; json?: boolean }
): Promise<void> {
  const days = Number(options.days ?? "14");
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error(`Invalid --days: ${options.days}. Use a positive day count.`);
  }
  const sessions = await sessionsForScope(scope);
  const projectRoots = [...new Set(sessions.map((s) => s.projectRoot).filter(Boolean))];
  const all: Array<BackfillEntry & { projectRoot: string }> = [];
  for (const projectRoot of projectRoots) {
    await initStorage(projectRoot);
    const entries = await backfillBlockers(new SessionManager(), { days, dryRun: options.dryRun === true });
    for (const entry of entries) all.push({ projectRoot, ...entry });
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify({ dryRun: options.dryRun === true, days, entries: all }, null, 2)}\n`);
    return;
  }
  const dismissed = all.filter((e) => e.action === 'dismiss').length;
  const stamped = all.filter((e) => e.action === 'blocker');
  const verb = options.dryRun ? 'Would' : 'Did';
  process.stdout.write(`${verb} dismiss ${dismissed} failure(s) older than ${days} day(s).\n`);
  process.stdout.write(`${verb} add a blocker to ${stamped.length} incomplete run(s):\n`);
  const counts = new Map<string, number>();
  for (const entry of stamped) {
    const key = `${entry.blocker!.source.padEnd(8)} ${entry.blocker!.kind}: ${entry.blocker!.subject}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const [key, count] of [...counts].sort((a, b) => b[1] - a[1])) {
    process.stdout.write(`  ${String(count).padStart(4)}  ${key}\n`);
  }
}

/**
 * How recently a session must have been touched to be left alone regardless of
 * what its owner pid says. Covers a writer that predates owner tracking and is
 * genuinely mid-run right now: without an owner to prove it alive, recency is
 * the only other evidence there is.
 */
const RECONCILE_SAFETY_WINDOW_MS = 10 * 60 * 1000;

async function reconcileSessionsCommand(
  scope: SessionScope,
  options: { lookback?: string; dryRun?: boolean; json?: boolean }
): Promise<void> {
  const lookbackSpec = (options.lookback ?? "all").trim().toLowerCase();
  let lookbackMs: number;
  if (lookbackSpec === "all") {
    lookbackMs = Number.MAX_SAFE_INTEGER;
  } else {
    const days = Number(lookbackSpec.replace(/d$/, ""));
    if (!Number.isFinite(days) || days <= 0) {
      throw new Error(`Invalid --lookback: ${options.lookback}. Use a day count (e.g. 90) or 'all'.`);
    }
    lookbackMs = days * 24 * 60 * 60 * 1000;
  }

  // Every project that has sessions in scope. Reconciliation is per-project
  // because storage is.
  const sessions = await sessionsForScope(scope);
  const projectRoots = [...new Set(sessions.map((s) => s.projectRoot).filter(Boolean))];
  if (projectRoots.length === 0) {
    if (options.json) process.stdout.write(`${JSON.stringify({ reconciled: [] }, null, 2)}\n`);
    else process.stdout.write("No sessions found.\n");
    return;
  }

  const cutoff = Date.now() - RECONCILE_SAFETY_WINDOW_MS;
  const all: Array<{ projectRoot: string; sessionId: string; agentName: string; reason: string }> = [];
  for (const projectRoot of projectRoots) {
    await initStorage(projectRoot);
    const sessionManager = new SessionManager();
    const reconciled = await reconcileOrphanedSessions({
      sessionManager,
      cutoff,
      lookbackMs,
      ...(options.dryRun === true && { dryRun: true }),
    });
    for (const entry of reconciled) {
      all.push({ projectRoot, sessionId: entry.sessionId, agentName: entry.agentName, reason: entry.reason });
    }
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify({ dryRun: options.dryRun === true, reconciled: all }, null, 2)}\n`);
    return;
  }

  if (all.length === 0) {
    process.stdout.write("Nothing to reconcile — no sessions are stuck.\n");
    return;
  }

  const verb = options.dryRun ? "Would settle" : "Settled";
  process.stdout.write(`${verb} ${all.length} stuck session(s):\n`);
  for (const entry of all) {
    const label = entry.reason === "interrupted" ? "interrupted" : "stranded on a dead child";
    process.stdout.write(`  ${entry.sessionId}  ${truncate(entry.agentName, 40)}  (${label})\n`);
  }
  if (options.dryRun) process.stdout.write("\nDry run — nothing was written. Re-run without --dry-run to apply.\n");
}

async function listSessionsCommand(
  scope: SessionScope,
  options?: { subagents?: boolean; limit?: string; json?: boolean; mock?: boolean }
): Promise<void> {
  let sessions = await sessionsForScope(scope);

  // Derive "running · subagent" over the full set BEFORE dropping subagents: the
  // running leaf that makes a suspended parent subagent-active is exactly the row
  // the next filter removes.
  markSubagentActive(sessions);

  // Filter out subagents unless --subagents is specified
  if (!options?.subagents) {
    sessions = sessions.filter((s) => !s.isSubAgent);
  }

  // --no-mock hides mock/test runs (they stay listed by default, marked "· mock")
  if (options?.mock === false) {
    sessions = sessions.filter((s) => !s.mock);
  }

  // Re-order for display now that subagentActive is known: live runs first, then
  // most-recently-active. (The upstream created-desc sort predates the flag.)
  sessions.sort(compareSessionsForList);

  // Apply limit. Reject non-numeric/non-positive values instead of silently
  // treating them as "no limit" (parseInt("abc") is NaN, so `limit > 0` was
  // false and every session printed).
  const limit = parseInt(options?.limit ?? "10", 10);
  if (options?.limit !== undefined && (Number.isNaN(limit) || limit <= 0)) {
    throw new Error(`Invalid --limit value "${options.limit}". Must be a positive integer.`);
  }
  if (sessions.length > limit) {
    sessions = sessions.slice(0, limit);
  }

  if (options?.json) {
    process.stdout.write(JSON.stringify(sessions, null, 2) + "\n");
    return;
  }

  if (sessions.length === 0) {
    if (scope.kind === "all") {
      process.stdout.write("No sessions found across all projects\n");
    } else {
      process.stdout.write(`No sessions for current project: ${scope.projectRoot}\n\n`);
      process.stdout.write("Use `agentuse sessions list --all` to search all projects.\n");
    }
    return;
  }

  // Calculate column widths
  const idWidth = 12; // First 12 chars of ULID
  // Base 10 ("incomplete"); grow to fit the widest composite label present
  // ("running · subagent · mock" = 25) so it doesn't push the table out of
  // alignment.
  const statusWidth = Math.min(25, Math.max(10, ...sessions.map((s) => sessionStatusText(s).length)));
  const projectWidth = scope.kind === "all"
    ? Math.min(28, Math.max(...sessions.map((s) => projectLabel(s.projectRoot).length)))
    : 0;
  const agentWidth = Math.min(
    40,
    Math.max(...sessions.map((s) => s.agentId.length))
  );

  // Header
  if (scope.kind === "all") {
    process.stdout.write("All sessions\n\n");
    process.stdout.write(
      `${"ID".padEnd(idWidth)}  ${"STATUS".padEnd(statusWidth)}  ${"PROJECT".padEnd(projectWidth)}  ${"AGENT".padEnd(agentWidth)}  DATE\n`
    );
    process.stdout.write(`${"-".repeat(idWidth + statusWidth + projectWidth + agentWidth + 18)}\n`);
  } else {
    process.stdout.write(`Sessions for current project: ${scope.projectRoot}\n\n`);
    process.stdout.write(
      `${"ID".padEnd(idWidth)}  ${"STATUS".padEnd(statusWidth)}  ${"AGENT".padEnd(agentWidth)}  DATE\n`
    );
    process.stdout.write(`${"-".repeat(idWidth + statusWidth + agentWidth + 16)}\n`);
  }

  // Rows
  for (const session of sessions) {
    const shortId = session.id.substring(0, idWidth);
    const statusText = sessionStatusText(session);
    const agent = truncate(session.agentId, agentWidth).padEnd(agentWidth);
    const date = formatDate(session.created);

    if (scope.kind === "all") {
      const project = truncate(projectLabel(session.projectRoot), projectWidth).padEnd(projectWidth);
      process.stdout.write(`${shortId}  ${statusText.padEnd(statusWidth)}  ${project}  ${agent}  ${date}\n`);
    } else {
      process.stdout.write(`${shortId}  ${statusText.padEnd(statusWidth)}  ${agent}  ${date}\n`);
    }
  }

  // Footer
  if (sessions.length > 0) {
    process.stdout.write(
      `\nShowing ${sessions.length} session(s). Use 'agentuse sessions show <id>' for details.\n`
    );
  }
}

async function showSession(
  scope: SessionScope,
  sessionId: string,
  options?: { json?: boolean; full?: boolean; allSearch?: boolean }
): Promise<void> {
  const match = await resolveSessionByScope(scope, sessionId, {
    ...(options?.allSearch !== undefined && { allSearch: options.allSearch })
  });
  const session = match.summary;
  const details = await getSessionDetails(session.dirPath);

  if (!details.session) {
    process.stderr.write(`Failed to read session: ${sessionId}\n`);
    process.exit(1);
  }

  const s = details.session;
  const allProjectSessions = await listSessions(session.projectRoot);
  markSubagentActive(allProjectSessions);
  const subagentActive = allProjectSessions.find((x) => x.id === s.id)?.subagentActive === true;
  const childSessions = allProjectSessions
    .filter((child) => child.parentSessionID === s.id)
    .sort((a, b) => a.created.getTime() - b.created.getTime() || a.id.localeCompare(b.id));

  // Include every descendant gate, not only direct children: while a leaf is
  // awaiting review, all managers above it are parked on the same human wait.
  const descendantIds = new Set<string>();
  let frontier = new Set([s.id]);
  while (frontier.size > 0) {
    const next = new Set<string>();
    for (const candidate of allProjectSessions) {
      if (!candidate.parentSessionID || !frontier.has(candidate.parentSessionID) || descendantIds.has(candidate.id)) continue;
      descendantIds.add(candidate.id);
      next.add(candidate.id);
    }
    frontier = next;
  }
  const descendantEvidence = await Promise.all(
    allProjectSessions
      .filter((candidate) => descendantIds.has(candidate.id))
      .map(async (candidate) => {
        const childDetails = await getSessionDetails(candidate.dirPath);
        return childDetails.session
          ? { session: childDetails.session, parts: childDetails.messages.flatMap((entry) => entry.parts) }
          : undefined;
      })
  );
  const timing = summarizeSessionTiming(s, [
    { session: s, parts: details.messages.flatMap((entry) => entry.parts) },
    ...descendantEvidence.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined),
  ]);

  if (options?.json) {
    process.stdout.write(JSON.stringify({ ...details, projectRoot: session.projectRoot, childSessions, timing }, null, 2) + "\n");
    return;
  }

  const showFull = options?.full ?? false;

  // Display session info

  process.stdout.write(`\n${"═".repeat(60)}\n`);
  process.stdout.write(`SESSION: ${s.id}\n`);
  process.stdout.write(`${"═".repeat(60)}\n\n`);

  if (match.allSearchMatch) {
    process.stdout.write(`Found in project: ${session.projectRoot}\n\n`);
  }

  process.stdout.write(`Agent:       ${s.agent.name}\n`);
  if (s.agent.description) {
    process.stdout.write(`Description: ${s.agent.description}\n`);
  }
  if (s.agent.filePath) {
    process.stdout.write(`File:        ${s.agent.filePath}\n`);
  }
  process.stdout.write(`Model:       ${s.model}\n`);
  process.stdout.write(`Started:     ${new Date(s.time.created).toLocaleString()}\n`);

  // Display session status. An agent-declared incomplete run is still
  // status 'error' on disk, but reads as its own state here.
  const isIncomplete = s.status === 'error' && s.error?.code === 'INCOMPLETE';
  const statusIcon = s.status === 'completed' ? '✓'
    : isIncomplete ? '⚠'
    : s.status === 'error' ? '✗'
    : subagentActive ? '⋯'
    : s.status === 'suspended' ? '⏸'
    : '⋯';
  const statusText = isIncomplete ? 'incomplete' : subagentActive ? 'running · subagent' : (s.status || 'unknown');
  process.stdout.write(`Status:      ${statusIcon} ${statusText}\n`);
  process.stdout.write(`Timing:      active ${timing.activeMs === null ? 'unavailable' : formatCompactDuration(timing.activeMs)} · approval wait ${formatCompactDuration(timing.approvalMs)} · wall ${formatCompactDuration(timing.wallMs)}\n`);
  if (s.mock) {
    process.stdout.write(`Mock:        ⚠ mock run: some or all tool results were fabricated, not executed\n`);
  }

  if (s.config.mcpServers && s.config.mcpServers.length > 0) {
    process.stdout.write(`MCP Servers: ${s.config.mcpServers.join(", ")}\n`);
  }

  process.stdout.write(`\nProject:     ${s.project.root}\n`);
  process.stdout.write(`Working Dir: ${s.project.cwd}\n`);

  if (childSessions.length > 0) {
    process.stdout.write(`\nSubagents:\n`);
    for (const child of childSessions) {
      process.stdout.write(
        `  - ${child.id.substring(0, 12)}  ${statusLabel(child.status, child.errorCode).padEnd(10)}  ${child.agentId}  ${formatDate(child.created)}\n`
      );
    }
    process.stdout.write(`    Inspect with: agentuse sessions show <subagent-id> --all-search\n`);
  }

  // Display session-level error (failures before LLM calls - auth, MCP, etc.)
  if (s.error) {
    process.stdout.write(`\n${"─".repeat(60)}\n`);
    const icon = s.error.code === 'USER_INTERRUPT' || s.error.code === 'INCOMPLETE' ? '⚠' : '✗';
    const label = s.error.code === 'USER_INTERRUPT' ? 'INTERRUPTED' : s.error.code === 'INCOMPLETE' ? 'INCOMPLETE' : 'ERROR';
    process.stdout.write(`${icon} ${label}: ${s.error.code}\n`);
    process.stdout.write(`  ${s.error.message}\n`);
    if (typeof s.error.statusCode === 'number') {
      process.stdout.write(`  HTTP ${s.error.statusCode}${s.error.url ? ` @ ${s.error.url}` : ''}\n`);
    }
    if (s.error.detail) {
      process.stdout.write(`  Provider response: ${s.error.detail}\n`);
    }
    process.stdout.write(`  Time: ${new Date(s.error.time).toLocaleString()}\n`);
  }

  // Display messages
  if (details.messages.length > 0) {
    process.stdout.write(`\n${"─".repeat(60)}\n`);

    const chronologicalParts = details.messages
      .flatMap(({ parts }) => parts)
      .sort((a, b) => a.id.localeCompare(b.id));
    const toolByCallId = new Map<string, string>();
    const recoveryCandidates = chronologicalParts.flatMap((candidate) => {
      if (candidate.type !== "tool") return [];
      const tool = candidate as Part & {
        type: "tool";
        callID: string;
        tool: string;
        state: { status: string; input?: unknown };
      };
      const targetCallId = extractToolRecovery(tool.state.input);
      toolByCallId.set(tool.callID, tool.tool);
      return [{
        callId: tool.callID,
        tool: tool.tool,
        status: tool.state.status,
        input: tool.state.input,
        ...(targetCallId && { recoversCallId: targetCallId }),
      }];
    });
    const recoveryLinks = resolveToolRecoveryLinks(recoveryCandidates);

    for (const { message, parts } of details.messages) {
      // Show message header only if multiple messages
      if (details.messages.length > 1) {
        process.stdout.write(`[Message ${message.id.substring(0, 8)}]\n`);
      }

      // Show user prompt (first line only for task, full for user input)
      const taskFirstLine = message.user.prompt.task.split("\n")[0];
      process.stdout.write(`Task: ${truncate(taskFirstLine, 80)}\n`);
      if (message.user.prompt.user) {
        process.stdout.write(`User: ${message.user.prompt.user}\n`);
      }

      // Show the full-rate spend split (non-cached input + output) so cheap,
      // re-counted cache reads don't inflate the headline; cached reads are
      // appended with a leading '+' to mark them as on-top, not inside, input.
      const tokens = message.assistant.tokens;
      const cached = Math.max(0, tokens.cache?.read ?? 0);
      const newInput = Math.max(0, tokens.input - cached);
      let statsLine = `Tokens: in ${newInput}, out ${tokens.output}`;
      statsLine += cached > 0 ? `, +${cached} cached` : '';

      // Add duration if completed timestamp exists
      if (message.time.completed) {
        const durationMs = message.time.completed - message.time.created;
        const durationSec = (durationMs / 1000).toFixed(1);
        statsLine += `  Wall duration: ${durationSec}s`;
      }
      process.stdout.write(statsLine + "\n");
      if (message.assistant.context) {
        const context = message.assistant.context;
        const compacted = context.compacted ? `, compacted ${context.compactions}x` : '';
        const left = context.contextLimit
          ? `${Math.max(0, 100 - context.usagePercentage).toFixed(1)}% left, `
          : '';
        const limit = context.contextLimit ? ` / ${context.contextLimit}` : '';
        process.stdout.write(
          `Context used: ${left}${context.activeTokens}${limit}${compacted}\n`
        );
      }

      // Show error if session failed
      if (message.assistant.error) {
        process.stdout.write(`\n✗ Error: ${message.assistant.error.message}\n`);
        if (message.assistant.error.type) {
          process.stdout.write(`  Type: ${message.assistant.error.type}\n`);
        }
      }

      // Count parts by type
      const partCounts: Record<string, number> = {};
      for (const part of parts) {
        partCounts[part.type] = (partCounts[part.type] || 0) + 1;
      }

      if (Object.keys(partCounts).length > 0) {
        const partSummary = Object.entries(partCounts)
          .map(([type, count]) => `${type}: ${count}`)
          .join(", ");
        process.stdout.write(`Parts: ${partSummary}\n`);
      }

      // Show tools summary
      const toolParts = parts.filter((p) => p.type === "tool") as Array<
        Part & {
          type: "tool";
          tool: string;
          state: {
            status: string;
            input?: unknown;
            output?: unknown;
            error?: string;
            time?: { start: number; end?: number };
          }
        }
      >;
      if (toolParts.length > 0) {
        // Count tools by name for summary
        const toolCounts: Record<string, number> = {};
        for (const tool of toolParts) {
          toolCounts[tool.tool] = (toolCounts[tool.tool] || 0) + 1;
        }
        const toolSummary = Object.entries(toolCounts)
          .map(([name, count]) => count > 1 ? `${name} x${count}` : name)
          .join(", ");
        process.stdout.write(`Tools: ${toolParts.length} calls (${truncate(toolSummary, 60)})\n`);
      }

      // Show interleaved output (text and tool parts in chronological order)
      // Sort parts by ULID id (which is chronologically sortable)
      const displayParts = parts
        .filter((p) => p.type === "text" || p.type === "tool" || p.type === "compaction" || p.type === "learning" || p.type === "error" || p.type === "log" || p.type === "verify")
        .sort((a, b) => a.id.localeCompare(b.id));

      if (displayParts.length > 0) {
        process.stdout.write(`\nOutput:\n`);

        for (const part of displayParts) {
          if (part.type === "text") {
            const textPart = part as Part & { type: "text"; text: string };
            if (textPart.text.trim()) {
              // Plain text output, no prefix
              process.stdout.write(`${textPart.text.trim()}\n`);
            }
          } else if (part.type === "tool") {
            const tool = part as Part & {
              type: "tool";
              callID: string;
              tool: string;
              state: {
                status: string;
                input?: unknown;
                output?: unknown;
                error?: string;
                resumePayload?: {
                  kind?: string;
                  approvalUrl?: string;
                  channelMessage?: {
                    url?: string;
                  };
                };
                time?: { start: number; end?: number };
              }
            };

            const recoveredBy = recoveryLinks.recoveryByFailedCallId.get(tool.callID);
            const recoveryTarget = recoveryLinks.recoveryTargetByCallId.get(tool.callID);
            const status =
              tool.state.status === "completed"
                ? "✓"
                : tool.state.status === "error"
                  ? recoveredBy ? "↻" : "✗"
                  : "…";

            // Format tool name: mcp__bash__run_bash -> Bash{run_bash}
            const toolName = formatToolName(tool.tool);

            // Extract main input for inline display
            const realInput = withoutToolIntent(tool.state.input);
            const mainInput = extractMainInput(realInput);
            const inputDisplay = mainInput ? ` (${truncate(mainInput, 60)})` : "";

            // Show duration if available
            let durationStr = "";
            if (tool.state.time?.start && tool.state.time?.end) {
              const durationMs = tool.state.time.end - tool.state.time.start;
              durationStr = durationMs < 1000
                ? ` ${durationMs}ms`
                : ` ${(durationMs / 1000).toFixed(1)}s`;
            }

            // Visual indicator for tool call
            const header = `─── ${status} ${toolName}${inputDisplay}${durationStr} `;
            const padding = Math.max(0, 60 - header.length);
            process.stdout.write(`\n${header}${"─".repeat(padding)}\n`);

            const intent = extractToolIntent(tool.state.input);
            if (intent) process.stdout.write(`Intent: ${intent}\n`);
            if (recoveryTarget) {
              const recoveryLabel = tool.state.status === "completed"
                ? "recovered failed call"
                : tool.state.status === "error"
                  ? "attempt failed for call"
                  : "recovering failed call";
              const inferred = recoveryTarget.inferred ? " (inferred from recovery chain)" : "";
              process.stdout.write(`Recovery: ${recoveryLabel} ${recoveryTarget.failedCallId}${inferred}\n`);
            }
            if (recoveredBy) {
              const recoveryTool = toolByCallId.get(recoveredBy.recoveryCallId) ?? "tool";
              const inferred = recoveredBy.inferred ? " · inferred from recovery chain" : "";
              process.stdout.write(`Recovered by: ${formatToolName(recoveryTool)} (${recoveredBy.recoveryCallId})${inferred}\n`);
            }

            // Show full input in --full mode
            if (showFull && tool.state.input !== undefined) {
              process.stdout.write(`Input:\n`);
              process.stdout.write(formatValueFull(realInput, "  ") + "\n");
            }

            const approvalUrl = tool.state.resumePayload?.approvalUrl ?? tool.state.resumePayload?.channelMessage?.url;
            if (tool.state.status === "pending" && tool.state.resumePayload?.kind === "await_human") {
              process.stdout.write(`Approval: pending\n`);
              if (approvalUrl) {
                process.stdout.write(`Review URL: ${approvalUrl}\n`);
              }
            }

            // Show output or error
            if (tool.state.status === "error" && tool.state.error) {
              if (showFull) {
                process.stdout.write(`Error:\n`);
                process.stdout.write(formatValueFull(tool.state.error, "  ") + "\n");
              } else {
                const errorOutput = formatToolOutput(tool.state.error, 150);
                process.stdout.write(`${errorOutput}\n`);
              }
            } else if (tool.state.status === "completed" && tool.state.output !== undefined) {
              if (showFull) {
                process.stdout.write(`Result:\n`);
                process.stdout.write(formatValueFull(tool.state.output, "  ") + "\n");
              } else {
                const outputValue = extractOutputValue(tool.state.output);
                const formattedOutput = formatToolOutput(outputValue, 150);
                process.stdout.write(`${formattedOutput}\n`);
              }
            }

            // Closing separator
            process.stdout.write(`${"─".repeat(60)}\n`);
          } else if (part.type === "compaction") {
            const c = part as Part & {
              type: "compaction";
              reason: string;
              tokensBefore: number;
              tokensAfter: number;
            };
            const before = c.tokensBefore ?? 0;
            const after = c.tokensAfter ?? 0;
            const pct = before > 0 ? Math.round(((before - after) / before) * 100) : 0;
            const reasonLabel = c.reason === "approval"
              ? "approval gate"
              : c.reason === "step"
                ? "step boundary"
                : "context limit";
            const detail = before > 0
              ? `${formatTokenCountCli(before)} → ${formatTokenCountCli(after)} tokens (-${pct}%), ${reasonLabel}`
              : `at ${reasonLabel}`;
            process.stdout.write(`\n⇲ Context compacted: ${detail}\n`);
          } else if (part.type === "learning") {
            const l = part as Part & {
              type: "learning";
              status: "captured" | "none" | "failed";
              source: LearningSource;
              count: number;
              titles?: string[];
              detail?: string;
            };
            const { title, message } = describeLearningOutcome({
              status: l.status,
              source: l.source,
              count: l.count ?? 0,
              titles: l.titles,
              detail: l.detail,
            });
            process.stdout.write(`\n✦ ${title}${message ? ` — ${message}` : ""}\n`);
          } else if (part.type === "error") {
            const e = part as Part & {
              type: "error";
              source: "agent" | "compaction";
              code?: string;
              message: string;
              detail?: string;
              statusCode?: number;
            };
            const { title, message } = describeErrorPart({
              source: e.source,
              code: e.code,
              message: e.message,
              detail: e.detail,
              statusCode: e.statusCode,
            });
            process.stdout.write(`\n✗ ${title}: ${truncate(message, 400)}\n`);
          } else if (part.type === "log") {
            const l = part as Part & { type: "log"; level: string; message: string };
            // Debug detail is reserved for the web view's "debug" toggle; keep the
            // CLI stream readable with only info/warn/error/system lines.
            if (l.level !== "debug") {
              process.stdout.write(`  [${l.level.toUpperCase()}] ${truncate(l.message, 400)}\n`);
            }
          } else if (part.type === "verify") {
            const v = part as Part & {
              type: "verify";
              verdict: "pass" | "fail" | "error" | "skipped";
              critique?: string;
              judge?: string;
              attempt: number;
              maxRedos: number;
              candidates?: Array<{ id: string; pass: boolean; critique?: string; settled?: boolean }>;
            };
            const mark = v.verdict === "pass" ? "✓" : v.verdict === "fail" ? "✗" : v.verdict === "skipped" ? "–" : "⚠";
            const label = v.verdict === "pass"
              ? `Verification passed${v.attempt > 0 ? ` (after ${v.attempt} redo${v.attempt === 1 ? "" : "s"})` : ""}`
              : v.verdict === "fail"
                ? `Verification failed (attempt ${v.attempt + 1} of ${v.maxRedos + 1})`
                : v.verdict === "skipped"
                  ? `Verification skipped (attempt ${v.attempt + 1} of ${v.maxRedos + 1})`
                  : "Verification judge error";
            const by = v.judge ? ` (judged by ${v.judge})` : "";
            process.stdout.write(`\n${mark} ${label}${by}\n`);
            if (v.candidates && v.candidates.length > 0) {
              for (const c of v.candidates) {
                const note = c.settled ? "unchanged, carried forward" : c.critique ? truncate(c.critique, 300) : "";
                process.stdout.write(`  ${c.pass ? "✓" : "✗"} ${c.id}${note ? ` · ${note}` : ""}\n`);
              }
            } else if (v.critique) {
              process.stdout.write(`  ${truncate(v.critique, 400)}\n`);
            }
          }
        }
      }
    }
  }

  process.stdout.write(`\n`);
}

function formatTokenCountCli(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
  return String(n);
}

function renderSessionMatches(matches: SessionSummary[], includeProject = false): string {
  return matches
    .map((m) => {
      const project = includeProject ? `  ${projectLabel(m.projectRoot)}` : "";
      return `  ${m.id.substring(0, 12)}  ${m.agentName}${project}`;
    })
    .join("\n");
}

async function resolveSessionByScope(
  scope: SessionScope,
  sessionId: string,
  options: { allSearch?: boolean } = {}
): Promise<SessionMatch> {
  const selectedSessions = await sessionsForScope(scope);
  const selectedMatches = selectedSessions.filter((s) =>
    s.id.toLowerCase().startsWith(sessionId.toLowerCase())
  );

  if (selectedMatches.length === 1) {
    return { summary: selectedMatches[0], allSearchMatch: false };
  }

  if (selectedMatches.length > 1) {
    throw new Error(`Multiple sessions match '${sessionId}':\n${renderSessionMatches(selectedMatches, scope.kind === "all")}\n\nPlease use a more specific ID.`);
  }

  if (options.allSearch && scope.kind !== "all") {
    const allMatches = (await listAllProjectSessions()).filter((s) =>
      s.id.toLowerCase().startsWith(sessionId.toLowerCase())
    );

    if (allMatches.length === 1) {
      return { summary: allMatches[0], allSearchMatch: true };
    }

    if (allMatches.length > 1) {
      throw new Error(`Multiple sessions match '${sessionId}' across projects:\n${renderSessionMatches(allMatches, true)}\n\nPlease use a more specific ID or pass --project <path>.`);
    }
  }

  const scopeText = scope.kind === "all"
    ? "all projects"
    : `current project: ${scope.projectRoot}`;
  const suggestion = scope.kind === "all" || options.allSearch
    ? ""
    : "\n\nTry:\n  agentuse sessions list --all\n  agentuse sessions show " + sessionId + " --all-search";
  throw new Error(`Session ${sessionId} was not found in ${scopeText}.${suggestion}`);
}

async function stopSession(
  scope: SessionScope,
  sessionId: string,
  options: { reason?: string; force?: boolean; allSearch?: boolean } = {}
): Promise<void> {
  const match = await resolveSessionByScope(scope, sessionId, {
    ...(options.allSearch !== undefined && { allSearch: options.allSearch })
  });
  const summary = match.summary;
  const serverOutcome = await stopSessionViaServer(summary, options);

  if (serverOutcome.handled && serverOutcome.mode === 'rejected') {
    process.stdout.write(`Session ${summary.id} was suspended on an approval gate.\n`);
    process.stdout.write(`Delivered a REJECT decision instead of a hard stop; the serve daemon is resuming the session so the agent records the rejection and finishes. Use --force to hard-stop without rejecting.\n`);
    return;
  }

  if (serverOutcome.handled && serverOutcome.dismissed) {
    process.stdout.write(`Session ${summary.id} had already ended with a failure. Marked it as reviewed (dismissed from needs-attention); its status and error are unchanged.\n`);
    return;
  }

  await initStorage(summary.projectRoot);
  const sessionManager = new SessionManager();

  // No daemon owns this project: a hard stop on a suspended approval gate
  // would orphan it (the agent never resumes, so state it manages stays
  // "awaiting approval" forever). Deliver the rejection in-process instead.
  if (!serverOutcome.handled && !options.force) {
    const rerouted = await rejectGateLocally(sessionManager, summary, options.reason);
    if (rerouted) return;
  }

  const stopped = await sessionManager.stopSessionTree(summary.id, {
    message: options.reason ?? 'Session stopped by user',
    // `sessions stop` is a human at the keyboard: stopping an already-failed
    // run means "reviewed, dismiss it from needs-attention".
    dismissEnded: true
  });

  if (stopped.length === 0) {
    throw new Error(`Session not found: ${summary.id}`);
  }

  const changed = stopped.filter((entry) => entry.stopped);
  if (changed.length === 0) {
    const dismissed = stopped.filter((entry) => entry.dismissed);
    if (dismissed.length > 0) {
      // Nothing was running; the failed run(s) were stamped as reviewed instead.
      process.stdout.write(`Session ${summary.id} had already ended. Marked ${dismissed.length} failed session(s) as reviewed (dismissed from needs-attention).\n`);
    } else {
      process.stdout.write(`Session ${summary.id} and its subagents were already ended.\n`);
    }
    return;
  }

  process.stdout.write(`Stopped ${changed.length} session(s):\n`);
  if (serverOutcome.handled) {
    process.stdout.write(`  server: active worker was asked to abort\n`);
  }
  for (const entry of stopped) {
    const marker = entry.stopped ? '✓' : '-';
    const suffix = entry.stopped ? '' : entry.dismissed ? ' (already ended; dismissed)' : ` (already ${entry.wasStatus})`;
    process.stdout.write(`  ${marker} ${entry.sessionId.substring(0, 12)}  ${entry.agentId}  was ${entry.wasStatus}${suffix}\n`);
  }
}

type ServerStopOutcome =
  | { handled: false }
  | { handled: true; mode: 'stopped' | 'rejected'; dismissed?: boolean };

async function stopSessionViaServer(
  summary: SessionSummary,
  options: { reason?: string; force?: boolean } = {}
): Promise<ServerStopOutcome> {
  const server = findServerForProject(summary.projectRoot);
  if (!server) return { handled: false };

  const project = server.projects?.find((entry) => path.resolve(entry.root) === path.resolve(summary.projectRoot))
    ?? server.projects?.find((entry) => path.resolve(summary.projectRoot).startsWith(path.resolve(entry.root) + path.sep))
    ?? server.projects?.[0];
  const url = `${serverBaseUrl(server)}/sessions/${encodeURIComponent(summary.id)}/stop`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: daemonRequestHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        ...(project?.id && { project: project.id }),
        ...(options.reason && { reason: options.reason }),
        ...(options.force && { force: true }),
      }),
    });
  } catch {
    // Daemon unreachable (a stale registry entry): nothing else owns the
    // session, so the caller handles the stop locally.
    return { handled: false };
  }
  // The daemon is up and answered no (unauthorized, unknown session). A local
  // stamp would not abort its worker and would bypass its approval cascade,
  // so report the daemon's answer and change nothing.
  if (!response.ok) throw await daemonResponseError(response, `Stopping session ${summary.id}`);
  let payload: Record<string, unknown> = {};
  try {
    payload = await response.json() as Record<string, unknown>;
  } catch {
    // Older daemons may answer without a JSON body; treat as a plain stop.
  }
  // Nothing was running and the daemon stamped the failed run(s) as
  // reviewed instead — surface that so the caller reports it accurately.
  const stoppedEntries = Array.isArray(payload.stopped)
    ? payload.stopped as Array<{ stopped?: boolean; dismissed?: boolean }>
    : [];
  const dismissed = stoppedEntries.length > 0
    && stoppedEntries.some((entry) => entry.dismissed === true)
    && stoppedEntries.every((entry) => entry.stopped !== true);
  return { handled: true, mode: payload.rejected === true ? 'rejected' : 'stopped', ...(dismissed && { dismissed: true }) };
}

// A hard stop on a suspended approval gate orphans it: the agent never
// resumes, so state it manages (store items, drafts) stays "awaiting
// approval" forever. When no serve daemon owns the project, deliver the
// rejection in-process for a session suspended on its OWN await_human gate.
// Returns true when the reject-resume ran (the stop is then complete).
// A session parked on a delegated child's gate (subagent_wait) needs the
// serve worker's cascade; warn and let the hard stop proceed.
async function rejectGateLocally(
  sessionManager: SessionManager,
  summary: SessionSummary,
  reason: string | undefined
): Promise<boolean> {
  const found = await sessionManager.findSession(summary.id);
  if (!found || found.session.status !== 'suspended') return false;
  const pending = await sessionManager.findPendingTool(summary.id, found.agentId);
  if (!pending || pending.part.state.status !== 'pending') return false;

  const pendingKind = pending.part.state.resumePayload?.kind;
  if (pendingKind === 'subagent_wait') {
    process.stdout.write(`Warning: session ${summary.id} is parked on a delegated sub-agent's approval gate, and no serve daemon owns this project, so the reject cascade cannot run. Hard-stopping discards the gate WITHOUT informing the agent; state the leaf agent manages may be left dangling. Start \`agentuse serve\` and stop it there to deliver a rejection instead.\n`);
    return false;
  }
  if (pendingKind !== 'await_human' && pendingKind !== 'tool_approval' && pending.part.tool !== 'await_human') {
    return false;
  }

  process.stdout.write(`Session ${summary.id} is suspended on an approval gate; delivering a REJECT decision so the agent records it before ending (use --force to hard-stop instead).\n`);
  try {
    await resumeSession(summary.id, {
      reject: reason ?? 'Discarded: session stopped by the reviewer',
      project: summary.projectRoot,
    });
    return true;
  } catch (err) {
    process.stdout.write(`Reject-resume failed (${(err as Error).message}); falling back to a hard stop.\n`);
    return false;
  }
}

async function resumeSession(
  sessionId: string,
  options: {
    approve?: string | boolean;
    reject?: string | boolean;
    comment?: string;
    choice?: string;
    remember?: string | boolean;
    toolResult?: string;
    prompt?: string;
    project?: string | boolean;
    allSearch?: boolean;
    directory?: string;
    debug?: boolean;
  }
): Promise<void> {
  logger.configure({
    level: options.debug ? LogLevel.DEBUG : LogLevel.INFO,
    ...(options.debug && { enableDebug: true })
  });

  if (options.directory && options.project !== undefined) {
    throw new Error("--directory and --project cannot be used together");
  }

  const selectedCwd = options.directory
    ? path.resolve(options.directory)
    : resolveProjectOption(options.project);
  const selectedProjectContext = options.directory
    ? resolveProjectContext(selectedCwd, { projectRoot: selectedCwd })
    : resolveProjectContext(selectedCwd);
  const selectedScope: SessionScope = { kind: "project", projectRoot: selectedProjectContext.projectRoot };
  const resolved = await resolveSessionByScope(selectedScope, sessionId, {
    ...(options.allSearch !== undefined && { allSearch: options.allSearch })
  });
  const summary = resolved.summary;

  await initStorage(summary.projectRoot);
  const sessionManager = new SessionManager();
  const found = await sessionManager.findSession(summary.id);
  if (!found) {
    throw new Error(`Session not found: ${summary.id}`);
  }
  if (!found.session.agent.filePath) {
    throw new Error(`Session ${summary.id} does not record an agent file path`);
  }
  if (options.remember !== undefined && (options.comment === undefined || options.comment.trim() === "")) {
    throw new Error("--remember requires --comment");
  }
  if (options.choice !== undefined && options.approve === undefined) {
    throw new Error("--choice requires --approve");
  }

  const fallbackCwd = resolved.allSearchMatch ? summary.projectRoot : selectedCwd;
  const { cwd, projectContext } = resolveResumeExecutionContext(
    found.session,
    summary.projectRoot,
    { ...(options.directory && { directory: options.directory }) },
    fallbackCwd
  );

  loadGlobalDefaults();
  if (projectContext.envFile) {
    try {
      dotenv.config({ path: projectContext.envFile, quiet: true });
    } catch {
      // Best-effort env loading, matching the rest of the CLI's forgiving posture.
    }
  }

  if (isExecutingSessionStatus(found.session.status)) {
    throw new Error(`Session ${summary.id} is already ${found.session.status}`);
  }

  if (found.session.status === "suspended") {
    const pending = await sessionManager.findPendingTool(summary.id, found.agentId);
    if (!pending) {
      throw new Error(`Session ${summary.id} is suspended, but no pending tool was found`);
    }

    const pendingKind = pending.part.state.status === "pending"
      ? pending.part.state.resumePayload?.kind
      : undefined;

    if (pendingKind === "subagent_wait") {
      // This session is a manager parked on a delegated sub-agent's approval gate.
      // Resolving the gate + resuming the chain (the cascade) runs in the serve
      // worker, not this in-process single-session resume — applying the decision
      // here would wrongly complete the subagent_wait bookmark. Direct the operator
      // to the manager approval surface, which targets the real leaf gate.
      throw new Error(
        `Session ${summary.id} is waiting on a delegated sub-agent's approval gate. ` +
        `Approve it from the manager run's approval page (\`agentuse serve\` or the approval URL), ` +
        `not \`sessions resume\`.`
      );
    }

    if (pendingKind === 'tool_approval') {
      if (options.comment !== undefined || options.choice !== undefined || options.remember !== undefined || options.toolResult !== undefined) {
        throw new Error('Generic tool approvals support --approve or --reject only');
      }
      if (options.approve === undefined && options.reject === undefined) {
        throw new Error(`Session ${summary.id} is waiting for approval to execute ${pending.part.tool}. Use --approve or --reject.`);
      }
    }

    if (options.toolResult !== undefined && pending.part.tool === "await_human") {
      // A gate is resolved only by a reviewer decision; raw JSON could bypass
      // the decision flags' shape entirely.
      throw new Error(`Session ${summary.id} is waiting for approval. Use --approve (with --choice on a pick gate), --reject, or --comment, not --tool-result.`);
    }

    const approvalResult = buildApprovalToolResult(options);
    const toolResult = approvalResult ?? (options.toolResult ? parseToolResult(options.toolResult) : undefined);

    if (!toolResult) {
      if (pendingKind === "await_human" || pending.part.tool === "await_human") {
        const input = pending.part.state.status === "pending" ? pending.part.state.input : undefined;
        const prompt = input && typeof input === "object" && typeof (input as Record<string, unknown>).prompt === "string"
          ? `\nPrompt: ${(input as Record<string, unknown>).prompt}`
          : "";
        throw new Error(`Session ${summary.id} is waiting for approval.${prompt}\nUse --approve, --reject, or --comment.`);
      }
      if (pendingKind === 'tool_approval') {
        throw new Error(`Session ${summary.id} is waiting for approval to execute ${pending.part.tool}. Use --approve or --reject.`);
      }
      throw new Error(`Session ${summary.id} is waiting on ${pending.part.tool}. Use --tool-result <json>.`);
    }

    let rememberTarget: { agentFilePath: string; stateRoot: string; instruction: string; model?: string | undefined; agentInstructions?: string | undefined; sessionId?: string | undefined; cap?: number | undefined } | undefined;
    let rememberAgent: Awaited<ReturnType<typeof parseAgent>> | undefined;
    if (options.remember !== undefined) {
      // Bare --remember defaults to the comment text (mirrors the web checkbox
      // reusing the comment); an explicit value overrides it.
      const remember = (typeof options.remember === 'string' ? options.remember : (options.comment ?? '')).trim();
      if (!remember) {
        throw new Error("--remember must not be empty (pass a value, or a non-empty --comment)");
      }
      if (pendingKind !== "await_human" && pending.part.tool !== "await_human") {
        throw new Error("--remember only applies to approval comments");
      }
      // --remember is the operator's explicit opt-in, so saving needs no
      // learning config. Injection into future runs is still gated by
      // learning.apply.
      rememberAgent = await parseAgent(found.session.agent.filePath);
      rememberTarget = {
        agentFilePath: found.session.agent.filePath,
        // The session's own state root, the one this agent's storage is keyed
        // by, not the cwd the resume happens to run from.
        stateRoot: projectContext.stateRoot,
        instruction: remember,
        model: rememberAgent.config.model,
        agentInstructions: rememberAgent.instructions,
        sessionId: summary.id,
        // So a note lands in the same bounded set a captured learning does: when
        // it is full the note replaces a rule instead of growing past the cap
        // into the region that is never injected.
        cap: effectiveCap(rememberAgent.config.learning),
      };
    }

    const resumed = await applyResumeToolResult({
      sessionManager,
      sessionId: summary.id,
      toolResult,
      skipTokenValidation: true,
      buildResumedMessages: true,
    });
    let enteredRunAgent = false;
    let executionBudget: ExecutionBudget | undefined;
    try {
      if (!resumed.resumedMessages) {
        throw new Error(`RESUME_HISTORY_INVALID: no resolved history was built for session ${summary.id}`);
      }
      const agentPath = resumed.agentFilePath ?? found.session.agent.filePath;
      const agent = agentPath === found.session.agent.filePath
        ? (await loadAgentForSession(found.session)).agent
        : await parseAgent(agentPath);
      const mcp = await connectMCP(
        agent.config.mcpServers,
        options.debug ?? false,
        path.dirname(agentPath),
        cwd
      );
      executionBudget = new ExecutionBudget((agent.config.timeout ?? 300) * 1000);
      const preparedExecution = await prepareAgentExecution({
        abortSignal: executionBudget.signal,
        agent,
        mcpClients: mcp,
        agentFilePath: agentPath,
        sessionManager,
        projectContext: { projectRoot: projectContext.projectRoot, stateRoot: projectContext.stateRoot, cwd },
        verbose: options.debug ?? false,
        existingSessionId: summary.id,
        prebuiltMessages: resumed.resumedMessages,
      });

      // From this boundary onward the reviewer decision is durable. A later
      // error may follow successful external effects, so reopening the gate
      // would invite the operator to approve and execute them a second time.
      enteredRunAgent = true;
      const result = await runAgent(
        agent,
        mcp,
        options.debug ?? false,
        executionBudget.signal,
        Date.now(),
        options.debug ?? false,
        agentPath,
        undefined,
        sessionManager,
        { projectRoot: projectContext.projectRoot, stateRoot: projectContext.stateRoot, cwd },
        undefined,
        preparedExecution,
        false,
        undefined,
        true,
        summary.id
      );

      // Opt-in automatic observation runs once inside runAgent's post-run
      // lifecycle. Deliberate reviewer learning is saved separately when Learn
      // is selected, so nothing extra is needed here.

      const disposition = classifyRunResult(result);
      process.stdout.write(JSON.stringify({
        success: disposition.success,
        sessionId: summary.id,
        status: disposition.status,
        ...(disposition.kind === 'incomplete' && { error: disposition.error }),
        result: {
          text: result.text,
          finishReason: result.finishReason,
          toolCalls: result.toolCallCount
        }
      }, null, 2) + "\n");
      if (!disposition.success) process.exitCode = disposition.exitCode;
    } catch (err) {
      if (!enteredRunAgent) {
        await restoreResumeToolResult({ sessionManager, rollback: resumed.rollback }).catch((restoreErr) => {
          logger.warn(`Failed to restore pending approval after resume error: ${(restoreErr as Error).message}`);
        });
      }
      throw err;
    } finally {
      await executionBudget?.finish();
    }

    // Resume + run succeeded above; persist the optional manual rule now so a
    // learnings-file write can't roll back an already-completed decision.
    if (rememberTarget) {
      try {
        await saveManualLearning(rememberTarget);
      } catch (persistErr) {
        logger.warn(`Failed to save remembered learning: ${(persistErr as Error).message}`);
      }
    }
    return;
  }

  if (options.approve !== undefined || options.reject !== undefined || options.comment !== undefined || options.remember !== undefined || options.toolResult) {
    throw new Error(`Session ${summary.id} is ${found.session.status}; approval and tool-result flags only apply to suspended sessions`);
  }

  const { agent } = await loadAgentForSession(found.session);
  const mcp = await connectMCP(
    agent.config.mcpServers,
    options.debug ?? false,
    path.dirname(found.session.agent.filePath),
    cwd
  );
  const continuationPrompt = buildContinuationPrompt(
    found.session,
    await sessionManager.getLastAssistantText(summary.id, found.agentId),
    options.prompt
  );
  const executionBudget = new ExecutionBudget((agent.config.timeout ?? 300) * 1000);
  const result = await runAgent(
    agent,
    mcp,
    options.debug ?? false,
    executionBudget.signal,
    Date.now(),
    options.debug ?? false,
    found.session.agent.filePath,
    undefined,
    sessionManager,
    { projectRoot: projectContext.projectRoot, stateRoot: projectContext.stateRoot, cwd },
    continuationPrompt,
    undefined,
    false,
    undefined,
    true
  );

  const disposition = classifyRunResult(result);
  process.stdout.write(JSON.stringify({
    success: disposition.success,
    continuedFrom: summary.id,
    status: disposition.status,
    ...(disposition.kind === 'incomplete' && { error: disposition.error }),
    result: {
      text: result.text,
      finishReason: result.finishReason,
      toolCalls: result.toolCallCount
    }
  }, null, 2) + "\n");
  if (!disposition.success) process.exitCode = disposition.exitCode;
}
