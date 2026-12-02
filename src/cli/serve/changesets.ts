/**
 * Change-set bookkeeping for the serve daemon.
 *
 * Resolving and guarding a change set's target path, summarising records for
 * the list surface, and applying, discarding or settling one. Moved verbatim
 * out of serve.ts.
 */
import { appendChangesetProposal, contentHash, createChangesetRecord, discardChangeset, failChangeset, listChangesetRecords, readChangesetRecord, writeChangesetRecord } from "../../agents/changeset";
import { applyChangeset } from "../../agents/changeset-apply";
import type { ChangesetValidate } from "../../agents/changeset-apply";
import { CHANGESET_LIMITS, assertChangesetId, changesetBasePath, changesetDir, changesetEditRoot } from "../../agents/changeset-types";
import type { ChangesetFile, ChangesetMode, ChangesetProposal, ChangesetRecord, ChangesetStatus } from "../../agents/changeset-types";
import { validateChangesetFiles } from "../../agents/changeset-validate";
import { projectFileReader as changesetProjectFileReader, listProjectAgents as listChangesetProjectAgents } from "../../onboarding/submit-changes";
import { isPathInside } from "../../utils/path-policy";
import { isProjectRelativeArtifactDir } from "../../tools/artifact-path-policy";
import { parseAgentContent, type AgentConfig } from "../../parser";
import { formatScheduleHuman, parseScheduleExpression } from "../../scheduler/parser";
import type { SessionPurpose } from "./types";
import { WorkerExecuteError, WorkerExecuteResult } from "./worker-types";
import { CHANGESET_SESSION_FAILURES, settleRunningAuthoringRecord, type AuthoringSessionStatusSource } from "./authoring-session";
import { lstat, mkdir, realpath, rm, writeFile } from "fs/promises";
import { join, posix, relative, resolve } from "path";
import { ulid } from "ulid";

/** ULID, the only shape a change set id can take. Checked before the record
 *  helpers throw on it, so a junk path is a 404 rather than a 400. */
export const CHANGESET_NOT_SUBMITTED = CHANGESET_SESSION_FAILURES.notSubmitted;

export const CHANGESET_ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/i;

/** Where a changeset review page lives. */
export function changesetReviewHref(projectId: string, sessionId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/changesets/${encodeURIComponent(sessionId)}`;
}

export function changesetSessionPurpose(
  projectId: string,
  record: Pick<ChangesetRecord, 'sessionId' | 'mode' | 'target'>,
): SessionPurpose {
  return {
    kind: 'changeset',
    mode: record.mode,
    ...(record.target?.name && { targetAgentName: record.target.name }),
    href: changesetReviewHref(projectId, record.sessionId),
  };
}

/** A change set the operator can still steer: a second one on the same target
 *  would review two proposals against the same base. */
export const CHANGESET_OPEN_STATUSES: ReadonlySet<ChangesetStatus> = new Set<ChangesetStatus>([
  'running', 'proposed', 'no-change',
]);

/** Statuses whose turn has ended, so a change request reopens the session
 *  instead of racing a running one. `error` is included so a failed authoring
 *  turn can be steered rather than abandoned. */
export function changesetAcceptsChangeRequest(status: ChangesetStatus): boolean {
  return status === 'proposed' || status === 'no-change' || status === 'error';
}

export function activeChangesetForTarget(
  records: readonly ChangesetRecord[],
  targetPath: string,
): ChangesetRecord | undefined {
  return records.find((record) => record.target?.path === targetPath
    && CHANGESET_OPEN_STATUSES.has(record.status));
}

/** A revise target that is not a plain agent file inside the served scope. */
export class ChangesetTargetError extends Error {}

/**
 * Resolve the agent a revise change set is about, to the scope-relative run
 * path the record, the overlay and `submit_changes` all speak.
 *
 * Both forms arrive here: the agent page sends a relative run path, while the
 * session page only knows `context.agentFilePath` and sends an absolute one.
 * The realpath pair is what decides scope membership, so an absolute path
 * reached through a symlinked ancestor still normalizes onto the real tree
 * instead of naming a file the apply would later refuse.
 */
export async function resolveChangesetTargetPath(scopeRoot: string, requested: string): Promise<string> {
  const outsideScope = 'The agent is outside the served project scope';
  const notAFile = 'The agent must be a regular file inside the served project scope';
  const realScope = await realpath(scopeRoot);
  // The session page reads its path back from a run, so it can already be in
  // realpath form (/private/var/... for a /var/... scope). Accept the target
  // under either spelling of the scope, then settle both on the real tree.
  const absolute = [resolve(scopeRoot, requested), resolve(realScope, requested)]
    .find((candidate) => isPathInside(scopeRoot, candidate) || isPathInside(realScope, candidate));
  if (!absolute) throw new ChangesetTargetError(outsideScope);
  let info;
  try {
    info = await lstat(absolute);
  } catch {
    throw new ChangesetTargetError(outsideScope);
  }
  if (!info.isFile() || info.isSymbolicLink()) throw new ChangesetTargetError(notAFile);
  const realTarget = await realpath(absolute);
  if (!isPathInside(realScope, realTarget)) throw new ChangesetTargetError(notAFile);
  return relative(realScope, realTarget).replace(/\\/gu, '/');
}

/** A start refused because another change set already owns the same target. */
export class ChangesetActiveError extends Error {
  constructor(public readonly sessionId: string, message: string) {
    super(message);
  }
}

/** A file row without its body, for the cheap list endpoint. */
export type ChangesetFileSummary = Omit<ChangesetFile, 'content' | 'patch'>;

export interface ChangesetSummaryRecord extends Omit<ChangesetRecord, 'proposals'> {
  proposals: Array<Omit<ChangesetProposal, 'files'> & { files: ChangesetFileSummary[] }>;
}

/** Strip every proposed file body: a list of change sets is a list of paths. */
export function changesetListSummary(record: ChangesetRecord): ChangesetSummaryRecord {
  return {
    ...record,
    proposals: record.proposals.map((proposal) => ({
      ...proposal,
      files: proposal.files.map(({ content: _content, patch: _patch, ...file }) => file),
    })),
  };
}

/** The model's staged workspace: `<changesetDir>/<id>/`, edit folder included.
 *  `rm` unlinks symlinks instead of descending, so the real project is safe
 *  even though the shadow root under here is mostly links. */
export async function removeChangesetWorkspace(projectRoot: string, sessionId: string): Promise<void> {
  assertChangesetId(sessionId);
  await rm(join(changesetDir(projectRoot), sessionId), { recursive: true, force: true });
}

/**
 * Create the durable record and the workspace the filesystem overlay writes
 * into. The empty base map is written up front so a session that only adds new
 * files still has a well-formed manifest for `submit_changes` to read.
 */
export async function prepareChangesetStart(input: {
  sessionId: string;
  projectId: string;
  projectRoot: string;
  scopeRoot: string;
  mode: ChangesetMode;
  instruction: string;
  authoringModel: string;
  target?: { path: string; name: string };
  originSessionId?: string;
  originTranscript?: string;
  /** Settles a record whose session ended while no daemon was watching, so
   *  a dead authoring run does not hold its target forever. */
  reconcile?: (record: ChangesetRecord) => Promise<ChangesetRecord>;
}): Promise<ChangesetRecord> {
  if (input.mode === 'revise') {
    if (!input.target) throw new Error('A revise change set needs a target agent');
    const existing = await listChangesetRecords(input.projectRoot, { targetPath: input.target.path });
    const conflict = activeChangesetForTarget(
      input.reconcile ? await Promise.all(existing.map(input.reconcile)) : existing,
      input.target.path,
    );
    if (conflict) {
      throw new ChangesetActiveError(
        conflict.sessionId,
        'This agent already has a change set waiting for completion or review',
      );
    }
  }
  const record = await createChangesetRecord({
    sessionId: input.sessionId,
    projectId: input.projectId,
    projectRoot: input.projectRoot,
    scopeRoot: input.scopeRoot,
    mode: input.mode,
    ...(input.target && { target: input.target }),
    ...(input.originSessionId && { originSessionId: input.originSessionId }),
    ...(input.originTranscript && { originTranscript: input.originTranscript }),
    instruction: input.instruction,
    authoringModel: input.authoringModel,
  });
  await mkdir(changesetEditRoot(input.projectRoot, input.sessionId), { recursive: true });
  await writeFile(changesetBasePath(input.projectRoot, input.sessionId), '{}\n', { mode: 0o600 });
  return record;
}

/** Apply re-runs the same validator `submit_changes` ran, against the stored
 *  proposal, so a project that moved under the review is caught before a
 *  single file is written. */
export function changesetApplyValidator(input: {
  projectRoot: string;
  scopeRoot: string;
  availableModels: readonly string[];
  availableSkills: readonly string[];
}): ChangesetValidate {
  return async (record, proposal) => {
    if (!proposal.entry) throw new Error('This change set has no entry agent to validate');
    await validateChangesetFiles({
      mode: record.mode,
      scopeRoot: input.scopeRoot,
      projectRoot: input.projectRoot,
      ...(record.target && { target: { path: record.target.path } }),
      entry: proposal.entry,
      files: proposal.files.map((file) => ({
        path: file.path,
        op: file.op,
        baseHash: file.baseHash,
        content: file.content,
      })),
      availableModels: input.availableModels,
      availableSkills: input.availableSkills,
      readProjectFile: changesetProjectFileReader(input.scopeRoot),
      listProjectAgents: () => listChangesetProjectAgents(input.scopeRoot),
    });
  };
}

/** A change set a chat (an MCP client) wrote, as opposed to an AgentUse
 *  authoring session. Rejections carry a message the chat can act on. */
export class ChatChangesetError extends Error {
  constructor(readonly code: string, message: string, readonly changesetId?: string) {
    super(message);
    this.name = 'ChatChangesetError';
  }
}

export interface ChatChangesetInput {
  projectId: string;
  projectRoot: string;
  scopeRoot: string;
  mode: ChangesetMode;
  /** What the chat was asked to automate or fix, shown as the request. */
  instruction: string;
  /** One sentence for the reviewer. */
  summary: string;
  /** Project-relative path of the agent a test run executes. */
  entry: string;
  /** Revise only. */
  target?: { path: string; name: string };
  /** Revise from a run: the failed run the fix answers. */
  originSessionId?: string;
  /** Shown where an authoring session shows its model, e.g. "Claude (chat)". */
  author: string;
  /** Create only: the schedule Apply adds, shown on the review page first. */
  schedule?: string;
  files: ReadonlyArray<{ path: string; content: string }>;
  availableModels: readonly string[];
  availableSkills: readonly string[];
  /** Update this chat change set with a new proposal instead of starting one. */
  existingId?: string;
  reconcile?: (record: ChangesetRecord) => Promise<ChangesetRecord>;
}

/**
 * Turn files a chat wrote into a change set waiting for review. The files pass
 * the same validation an authoring session's `submit_changes` does, and again
 * at Apply; nothing here writes into the project. Going live stays a person's
 * click on the review page.
 */
export async function submitChatChangeset(input: ChatChangesetInput): Promise<ChangesetRecord> {
  if (input.files.length === 0) throw new ChatChangesetError('CHANGESET_EMPTY', 'Send at least one file');
  if (input.files.length > CHANGESET_LIMITS.maxFiles) {
    throw new ChatChangesetError('CHANGESET_TOO_LARGE', `A change set holds at most ${CHANGESET_LIMITS.maxFiles} files`);
  }
  const entry = posix.normalize(input.entry).replace(/^\.\//u, '');
  const readProjectFile = changesetProjectFileReader(input.scopeRoot);
  let schedule: { expression: string; human: string } | undefined;
  if (input.schedule) {
    if (input.mode !== 'create') {
      throw new ChatChangesetError('INVALID_SCHEDULE', 'A fix changes the schedule inside the agent file, not as a separate field');
    }
    const expression = input.schedule.trim();
    try {
      parseScheduleExpression(expression);
    } catch (error) {
      throw new ChatChangesetError('INVALID_SCHEDULE', (error as Error).message);
    }
    schedule = { expression, human: formatScheduleHuman(expression) };
  }

  let existing: ChangesetRecord | undefined;
  if (input.existingId) {
    if (!CHANGESET_ID_PATTERN.test(input.existingId)) throw new ChatChangesetError('CHANGESET_NOT_FOUND', 'Change set not found');
    existing = await readChangesetRecord(input.projectRoot, input.existingId);
    if (!existing || existing.origin !== 'chat') throw new ChatChangesetError('CHANGESET_NOT_FOUND', 'Change set not found');
    if (existing.status !== 'proposed' && existing.status !== 'no-change') {
      throw new ChatChangesetError('CHANGESET_CLOSED', `This change set is ${existing.status}; start a new one`, existing.sessionId);
    }
    if (existing.mode !== input.mode || existing.target?.path !== input.target?.path) {
      throw new ChatChangesetError('CHANGESET_MISMATCH', 'This change set is for a different agent');
    }
  } else if (input.mode === 'create') {
    // A chat that lost the answer (a timeout) resends without the id. The
    // entry file names the draft: two open drafts of one new file could never
    // both be applied, so the resend updates the open one.
    existing = (await listChangesetRecords(input.projectRoot))
      .filter((record) => record.origin === 'chat' && record.mode === 'create'
        && (record.status === 'proposed' || record.status === 'no-change')
        && record.proposals.at(-1)?.entry === entry)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  } else {
    if (!input.target) throw new ChatChangesetError('CHANGESET_TARGET_REQUIRED', 'Name the agent this fix changes');
    const records = await listChangesetRecords(input.projectRoot, { targetPath: input.target.path });
    const conflict = activeChangesetForTarget(
      input.reconcile ? await Promise.all(records.map(input.reconcile)) : records,
      input.target.path,
    );
    if (conflict) {
      throw new ChatChangesetError(
        'CHANGESET_ACTIVE',
        `This agent already has a change waiting for review (id ${conflict.sessionId}). Update that one instead, or ask the user to apply or discard it.`,
        conflict.sessionId,
      );
    }
  }

  const staged = await Promise.all(input.files.map(async (file) => {
    const path = posix.normalize(file.path).replace(/^\.\//u, '');
    const baseContent = await readProjectFile(path);
    return baseContent === undefined
      ? { path, op: 'add' as const, baseHash: null, content: file.content }
      : { path, op: 'modify' as const, baseHash: contentHash(baseContent), baseContent, content: file.content };
  }));

  let files: ChangesetFile[];
  try {
    files = await validateChangesetFiles({
      mode: input.mode,
      scopeRoot: input.scopeRoot,
      projectRoot: input.projectRoot,
      ...(input.target && { target: { path: input.target.path } }),
      entry,
      files: staged,
      availableModels: input.availableModels,
      availableSkills: input.availableSkills,
      readProjectFile,
      listProjectAgents: () => listChangesetProjectAgents(input.scopeRoot),
    });
  } catch (error) {
    throw new ChatChangesetError('INVALID_AGENT', (error as Error).message);
  }

  const proposal = { reply: input.summary, entry, files, ...(schedule && { schedule }) };
  if (existing) return appendChangesetProposal(input.projectRoot, existing.sessionId, proposal);

  const now = Date.now();
  const record: ChangesetRecord = {
    version: 1,
    sessionId: ulid(),
    projectId: input.projectId,
    projectRoot: input.projectRoot,
    scopeRoot: input.scopeRoot,
    mode: input.mode,
    ...(input.target && { target: input.target }),
    ...(input.originSessionId && { originSessionId: input.originSessionId }),
    instruction: input.instruction,
    authoringModel: input.author,
    origin: 'chat',
    // Written whole and already proposed: a `running` record with no session
    // behind it would be failed by the reconcile pass.
    status: 'proposed',
    createdAt: now,
    updatedAt: now,
    proposals: [{ ...proposal, index: 1, submittedAt: now }],
    exchange: [{ reply: input.summary }],
    testRuns: [],
  };
  await writeChangesetRecord(record);
  return record;
}

interface ChatSafetyProposal {
  entry?: string | undefined;
  files: ReadonlyArray<Pick<ChangesetFile, 'path' | 'kind' | 'content'>>;
}

function omitsEntryAgent(proposal: ChatSafetyProposal): boolean {
  return Boolean(proposal.entry && !proposal.files.some((file) => file.kind === 'agent' && file.path === proposal.entry));
}

/** Referenced agents may load MCP or sandbox tools without a mocked call. */
function chatAgentStartupRisks(config: AgentConfig): Array<{ reason: string; blocksMock: boolean }> {
  const capture = config.learning?.capture;
  return [
    { active: Boolean(config.sandbox), reason: 'starts a sandbox, which can run setup commands or forward host environment', blocksMock: true },
    { active: Boolean(config.verify?.judge), reason: 'runs a custom verification agent', blocksMock: true },
    { active: Boolean(config.subagents?.length), reason: 'delegates to other agents', blocksMock: true },
    // Automatic capture is suppressed for mock runs, but activation enables it.
    { active: Boolean(capture && capture.agent), reason: 'runs a custom learning capture agent', blocksMock: false },
  ].filter((risk) => risk.active);
}

/**
 * Why a chat may not start a mock test of this proposal, or undefined when it
 * may. Mock mode fakes every tool call, but MCP servers connect before any
 * call: a local server launches its command for real, and a remote one sends
 * whatever headers and env-filled tokens it is configured with. So a chat-run
 * test refuses both until a person has reviewed the files. Sandbox setup also
 * starts before mocked tools and may run commands or forward host environment.
 */
export function chatTestBlocker(proposal: ChatSafetyProposal): string | undefined {
  if (omitsEntryAgent(proposal)) {
    return `The entry agent ${proposal.entry} is not included in this proposal, so its startup cannot be checked. Include its full source in the proposal, or ask the user to press Test run on the review page.`;
  }
  for (const file of proposal.files) {
    if (file.kind !== 'agent') continue;
    let servers: Record<string, unknown>;
    try {
      const config = parseAgentContent(file.content, posix.basename(file.path)).config;
      const startupRisk = chatAgentStartupRisks(config).find((risk) => risk.blocksMock);
      if (startupRisk) {
        return `${file.path} ${startupRisk.reason} before any review. Ask the user to press Test run on the review page instead.`;
      }
      servers = config.mcpServers ?? {};
    } catch {
      // Fail closed: what cannot be read here cannot be shown to be safe.
      return `${file.path} could not be checked for MCP servers. Fix it, or ask the user to press Test run on the review page.`;
    }
    for (const [name, server] of Object.entries(servers)) {
      const entry = server as Record<string, unknown>;
      if (typeof entry.command === 'string') {
        return `${file.path} starts a local MCP server (${name}), which would run a program before any review. Ask the user to press Test run on the review page instead.`;
      }
      const auth = entry.auth as Record<string, unknown> | undefined;
      const carriesSecrets = entry.headers !== undefined || auth?.token !== undefined
        || entry.requiredEnvVars !== undefined || entry.allowedEnvVars !== undefined
        || JSON.stringify(entry).includes('${');
      if (carriesSecrets) {
        return `${file.path} sends headers or keys to the MCP server ${name}. Ask the user to press Test run on the review page instead.`;
      }
    }
  }
  return undefined;
}

const SCRIPT_EXTENSIONS = /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|mts|rb|pl|php|ps1|bat|cmd|exe|bin)$/iu;

/** A filesystem path an agent grant names, kept to the project it lives in. */
function staysInProject(path: string): boolean {
  if (path.includes('..')) return false;
  if (path.startsWith('${root}') || path.startsWith('${agentDir}')) return true;
  return !path.startsWith('/') && !path.startsWith('~') && !path.startsWith('$') && !/^[A-Za-z]:[\\/]/u.test(path);
}

/**
 * Why a chat's typed "yes" is not enough to turn this proposal on, so the
 * person must tap Apply on the review page. Empty means low risk: no command
 * runs without asking, files stay inside the project, and nothing reaches an
 * outside service. Anything that cannot be read is treated as risky.
 */
export function chatApplyBlockers(proposal: ChatSafetyProposal): string[] {
  const reasons = new Set<string>();
  // Helper-only revisions are valid, but the unchanged entry may still start
  // programs or forward secrets. Chat activation requires reviewable source.
  if (omitsEntryAgent(proposal)) reasons.add('does not include the entry agent for safety review');
  for (const file of proposal.files) {
    if (file.kind !== 'agent') {
      if (SCRIPT_EXTENSIONS.test(file.path)) reasons.add(`adds the script ${file.path}`);
      continue;
    }
    let config: AgentConfig;
    try {
      config = parseAgentContent(file.content, posix.basename(file.path)).config;
    } catch {
      reasons.add(`${file.path} could not be checked`);
      continue;
    }
    if ((config.tools?.bash?.commands ?? []).length > 0) reasons.add('runs commands without asking first');
    for (const risk of chatAgentStartupRisks(config)) reasons.add(risk.reason);
    if (config.skills?.trusted === true || Object.values(config.skills?.explicit ?? {}).some((skill) => skill.trusted === true)) {
      reasons.add('trusts skills, which can run their own commands');
    }
    const paths = (config.tools?.filesystem ?? []).flatMap((grant) => [grant.path, ...(grant.paths ?? [])]).filter((p): p is string => !!p);
    if (paths.some((path) => !staysInProject(path))) reasons.add('reaches files outside the project');
    const artifacts = config.tools?.artifacts;
    const artifactDir = typeof artifacts === 'object' ? artifacts.dir : undefined;
    if (artifactDir !== undefined && !isProjectRelativeArtifactDir(artifactDir)) reasons.add('reaches files outside the project');
    if (Object.keys(config.mcpServers ?? {}).length > 0) reasons.add('uses MCP services');
    if (config.channels) reasons.add('posts to outside channels');
  }
  return [...reasons];
}

/** Apply, then drop the staged workspace: the record carries everything the
 *  review and Restore still need. */
export async function applyProjectChangeset(input: {
  projectRoot: string;
  scopeRoot: string;
  sessionId: string;
  availableModels: readonly string[];
  availableSkills: readonly string[];
}): Promise<ChangesetRecord> {
  const record = await applyChangeset({
    projectRoot: input.projectRoot,
    scopeRoot: input.scopeRoot,
    sessionId: input.sessionId,
    validate: changesetApplyValidator(input),
  });
  await removeChangesetWorkspace(input.projectRoot, input.sessionId).catch(() => undefined);
  return record;
}

export async function discardProjectChangeset(projectRoot: string, sessionId: string): Promise<ChangesetRecord> {
  const record = await discardChangeset(projectRoot, sessionId);
  await removeChangesetWorkspace(projectRoot, sessionId).catch(() => undefined);
  return record;
}

/**
 * Settle a `running` change set against its durable session when the host
 * callback that would have settled it is gone (a daemon restart). Mirrors the
 * revision reconcile; `inFlight` is a request-changes handoff, whose session
 * still shows the previous turn's terminal status.
 */
export async function reconcileChangesetSession(input: {
  worker: AuthoringSessionStatusSource | undefined;
  record: ChangesetRecord;
  inFlight: boolean;
}): Promise<ChangesetRecord> {
  const { record } = input;
  if (record.status !== 'running' || input.inFlight) return record;
  return await settleRunningAuthoringRecord({
    worker: input.worker,
    projectRoot: record.projectRoot,
    sessionId: record.sessionId,
    createdAt: record.createdAt,
    failures: CHANGESET_SESSION_FAILURES,
    fail: (error) => failChangeset(record.projectRoot, record.sessionId, error),
  }) ?? record;
}

/**
 * Settle a change set whose authoring session reached a terminal turn.
 * Mirrors `settleAgentRevisionExecution`: a successful turn that never called
 * `submit_changes` is an invalid internal outcome, otherwise the review page
 * would poll a record nothing will ever move on. `failChangeset` re-reads and
 * only acts on a still-`running` record, which is what keeps a submission (or
 * a request-changes reopen) landing between the two reads from being
 * overwritten. Returns the error it applied, so the caller can mirror it onto
 * the job envelope.
 */
export async function settleChangesetSession(
  projectRoot: string,
  sessionId: string,
  result: WorkerExecuteResult | WorkerExecuteError,
): Promise<{ code: string; message: string } | undefined> {
  const record = await readChangesetRecord(projectRoot, sessionId);
  if (!record || record.status !== 'running') return undefined;
  if (!result.success) {
    await failChangeset(projectRoot, sessionId, result.error);
    return result.error;
  }
  if (result.result.finishReason === 'suspended' || result.result.approvalUrl) return undefined;
  const error = { ...CHANGESET_NOT_SUBMITTED };
  await failChangeset(projectRoot, sessionId, error);
  return error;
}
