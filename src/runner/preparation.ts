import { executionBudgetFor } from './execution-budget';
import { dirname } from 'path';
import { buildFreshInstructions } from './instructions';
import { computeAgentId } from '../utils/agent-id';
import { createSubAgentTools } from '../subagent';
import {
  DoomLoopDetector,
  resolveSafeVariables,
  type PathResolverContext
} from '../tools/index.js';
import { logger } from '../utils/logger';
import { resolveMaxSteps, DEFAULT_MAX_STEPS } from '../utils/config';
import {
  applyModelFallbackPolicy,
  applyRunModelOverride,
  resumeModelPin,
  snapshotModelFallbackPolicy,
} from '../utils/model-alias';
import { version as packageVersion } from '../../package.json';
import type { PrepareAgentOptions, PreparedAgentExecution } from './types';
import type { ToolSet } from 'ai';
import { loadAgentTools, type LoadedAgentTools } from './tools-loader';
import { EffectWAL } from './effect-wal';
import { createLiveToolOutputRelay } from './live-tool-output';
import {
  buildSystemMessages,
  ensureAutonomousAgentPrompt,
  ensurePersistentStoreBoundary,
} from './system-messages';
import { buildAutonomousAgentPrompt } from './prompt';
import { isCodeModeEnabled } from './code-mode';
import { createSessionAndMessage } from './session-helper';
import { classifyFailure } from './failure';
import { bindToolsToSnapshot, createToolsSnapshot, refreshStaleToolsSnapshot } from './tool-snapshot';
import { REPORT_OUTCOME_TOOL } from '../tools/report-outcome.js';
import { rehydrateMessages, ensureTrailingUserTurn, type SessionManager } from '../session';
import type { AssistantTokens } from '../session/usage';
import { resolveVerifyPlacements, withGateVerify } from '../verify/gate.js';
import { applyProviderSystemMessages } from '../plugin/provider-behavior';
import { agentUpdateNote } from './agent-version';

/** What a preparation has allocated but not yet handed to its caller. */
interface PreparationOwnership {
  /** Set only when this call created (or promoted) the session. A resumed
   * session's status belongs to the resume path, never to this rollback. */
  createdSession?: { sessionManager: SessionManager; sessionID: string; agentId: string };
  tools?: Pick<LoadedAgentTools, 'store' | 'sandboxInstance'>;
}

/**
 * Prepare agent execution - shared setup logic for both streaming and non-streaming modes
 * This extracts the common setup code to avoid duplication between runAgent and serve.ts
 *
 * The caller owns the session and resources only once this returns (through
 * `cleanup`). Until then preparation owns them: a failure after the session or
 * tools exist releases what was allocated and fails a session this call
 * created, so no caller is left with a running session nobody will finish.
 */
export async function prepareAgentExecution(options: PrepareAgentOptions): Promise<PreparedAgentExecution> {
  const owned: PreparationOwnership = {};
  try {
    return await prepareOwnedAgentExecution(options, owned);
  } catch (error) {
    await rollbackPreparation(owned, error, options.abortSignal);
    throw error;
  }
}

/** Best-effort: a cleanup failure must never replace the error that caused it. */
async function rollbackPreparation(owned: PreparationOwnership, error: unknown, abortSignal?: AbortSignal): Promise<void> {
  try {
    await owned.tools?.store?.releaseLock();
  } catch (cleanupError) {
    logger.debug(`Failed to release store after preparation error: ${(cleanupError as Error).message}`);
  }
  try {
    await owned.tools?.sandboxInstance?.kill();
  } catch (cleanupError) {
    logger.debug(`Failed to stop sandbox after preparation error: ${(cleanupError as Error).message}`);
  }
  const created = owned.createdSession;
  if (created) {
    try {
      await created.sessionManager.setSessionError(created.sessionID, created.agentId, classifyFailure(error, abortSignal));
    } catch (cleanupError) {
      logger.debug(`Failed to mark session ${created.sessionID} failed after preparation error: ${(cleanupError as Error).message}`);
    }
  }
}

async function prepareOwnedAgentExecution(
  options: PrepareAgentOptions,
  owned: PreparationOwnership,
): Promise<PreparedAgentExecution> {
  const {
    agent,
    mcpClients,
    subagentModelOverride,
    agentFilePath,
    cliMaxSteps,
    sessionManager,
    projectContext,
    userPrompt,
    abortSignal,
    pluginManager,
    verbose = false,
    existingSessionId,
    rebuildMissingToolsSnapshot = false,
    prebuiltMessages,
    trigger,
    newSessionId,
    preparedSession,
    adoptAgentVersion,
  } = options;

  // Resolve safe variables in instructions (${root}, ${agentDir}, ${tmpDir} - NOT ${env:*})
  const pathContext: PathResolverContext = {
    projectRoot: projectContext?.projectRoot ?? process.cwd(),
    agentDir: agentFilePath ? dirname(agentFilePath) : undefined,
  };
  let resolvedInstructions = resolveSafeVariables(agent.instructions, pathContext);
  const fresh = !existingSessionId
    ? await buildFreshInstructions({ agent, agentFilePath, projectContext })
    : undefined;
  if (fresh) resolvedInstructions = fresh.instructions;
  const learningsApplied = fresh?.learningsApplied ?? 0;
  const learningsStored = fresh?.learningsStored ?? 0;
  const learningsCap = fresh?.learningsCap ?? 0;
  const learningsInjectedIds = fresh?.learningsInjectedIds ?? [];

  // Precedence: CLI > Agent YAML > Default
  const maxSteps = resolveMaxSteps(cliMaxSteps, agent.config.maxSteps);

  // Create doom loop detector to catch agents stuck in repetitive tool calls
  const doomLoopDetector = new DoomLoopDetector({ threshold: 3, action: 'error' });

  logger.debug(`Running agent with model: ${agent.config.model}`);

  // Create session first so sandbox can use the session ID for its output directory
  let sessionID: string | undefined;
  let assistantMsgID: string | undefined;
  let priorTokens: AssistantTokens | undefined;
  let agentId = computeAgentId(agentFilePath, projectContext?.stateRoot, agent.name);
  let systemMessages: Array<{ role: string; content: string }>;
  let resumedMessages = prebuiltMessages;
  let userMessage: string;
  let cacheableUserMessage: string | undefined;
  let effectiveSubagentModelOverride = subagentModelOverride;

  logger.debug(`Session manager available: ${!!sessionManager}, Project context available: ${!!projectContext}`);

  if (existingSessionId) {
    if (!sessionManager) {
      throw new Error('Cannot resume without a session manager');
    }

    const found = await sessionManager.findSession(existingSessionId);
    if (!found) {
      throw new Error(`Session not found: ${existingSessionId}`);
    }
    if (found.session.config.resultSourceSessionId) {
      throw new Error('Result test sessions cannot be resumed as live runs. Start another test result --session using the original source.');
    }
    if (found.session.config.replaySourceSessionId) {
      throw new Error('Replay sessions cannot be resumed as live runs. Start another test --replay instead.');
    }
    // A daemon restart reconstructs the root and subagent tools from agent
    // files. A persisted run-wide override is authoritative for both; otherwise
    // a changed alias or a new resume request could split the hierarchy across
    // different policies. Legacy sessions have no snapshot, so an override
    // explicitly supplied to this resume remains a deliberate new choice.
    const persistedModelOverride = found.session.config.modelOverride;
    const persistedModelFallback = found.session.config.modelFallback;
    effectiveSubagentModelOverride = persistedModelOverride ?? subagentModelOverride;
    if (persistedModelOverride) {
      applyRunModelOverride(agent.config, persistedModelOverride);
    } else if (persistedModelFallback) {
      applyModelFallbackPolicy(agent.config, persistedModelFallback);
    }
    if (!persistedModelOverride && !subagentModelOverride) {
      // A normal resume continues on the model the session started with (see
      // resumeModelPin): the agent file was re-parsed just now, so an alias
      // would otherwise change model in the middle of one conversation.
      const pinnedModel = resumeModelPin(agent.config, found.session.model);
      if (pinnedModel) {
        logger.info(
          `Resuming on ${pinnedModel} (the model this session started with); ` +
            `${agent.config.modelAlias ?? 'the configured default'} now points at ${agent.config.model}`
        );
        agent.config.model = pinnedModel;
        // Legacy sessions persisted the selected model but not the alias's
        // fallback policy. Keep the pin first and use today's other resolved
        // candidates as a best-effort recovery path.
        if (!persistedModelFallback && agent.config.modelCandidates) {
          agent.config.modelCandidates = [
            pinnedModel,
            ...agent.config.modelCandidates.filter((candidate) => candidate !== pinnedModel),
          ];
        }
      }
    }

    sessionID = existingSessionId;
    agentId = found.agentId;
    const message = await sessionManager.getPrimaryMessage(existingSessionId, found.agentId);
    if (!message) {
      throw new Error(`Session message not found: ${existingSessionId}`);
    }
    assistantMsgID = message.id;
    // Carry the cumulative token total forward so the resumed run's usage adds
    // to it rather than overwriting it (keeps the session count monotonic).
    priorTokens = message.assistant.tokens;
    const persistedSystemMessages = message.assistant.system.map(content => ({ role: 'system', content }));
    const todayDate = new Date().toLocaleDateString('en-US', {
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    });
    const runtimePrompt = buildAutonomousAgentPrompt(
      todayDate,
      found.session.agent?.isSubAgent ?? false,
      isCodeModeEnabled(),
    );
    systemMessages = ensureAutonomousAgentPrompt(
      agent.config.store
      ? ensurePersistentStoreBoundary(persistedSystemMessages)
      : persistedSystemMessages,
      runtimePrompt,
    ) as Array<{ role: string; content: string }>;
    // Runtime policy reconciliation moves its message first. Restore the
    // provider's declared prepend/append order afterwards, just as fresh runs
    // do, including legacy sessions whose provider tags were not persisted.
    systemMessages = await applyProviderSystemMessages(systemMessages, agent.config.model);
    const persistedSystemChanged =
      systemMessages.length !== persistedSystemMessages.length
      || systemMessages.some((systemMessage, index) =>
        systemMessage.role !== persistedSystemMessages[index]?.role
        || systemMessage.content !== persistedSystemMessages[index]?.content
      );
    if (persistedSystemChanged) {
      // Upgrade legacy sessions in place. This keeps diagnostics and later
      // resumes aligned with the model-facing history. Compare content as well
      // as length so an older policy version is replaced exactly once.
      if (typeof sessionManager.updateMessage === 'function') {
        await sessionManager.updateMessage(existingSessionId, found.agentId, message.id, {
          assistant: { system: systemMessages.map(systemMessage => systemMessage.content) },
        });
      } else {
        // Minimal embedders used for one-shot execution may expose enough of
        // the session interface to read a continuation but not mutate it. The
        // provider request is still reconciled below; a full SessionManager
        // persists the migration for later resumes.
        logger.debug('Session manager cannot persist runtime prompt reconciliation');
      }
    }
    userMessage = message.user.prompt.user
      ? `${message.user.prompt.task}\n\n${message.user.prompt.user}`
      : message.user.prompt.task;
    const resumedHistory = resumedMessages ?? await rehydrateMessages(sessionManager, existingSessionId, found.agentId) ?? [];
    // Context snapshots contain the previous system history. Reconcile their
    // runtime-owned policy independently so a kill-switch change affects both
    // the persisted diagnostics and the actual provider request.
    resumedMessages = ensureAutonomousAgentPrompt(resumedHistory, runtimePrompt) as any;
    if (agent.config.store) {
      // Context snapshots can predate the persisted-message upgrade above, so
      // enforce the same boundary directly in the history sent to the model.
      resumedMessages = ensurePersistentStoreBoundary(resumedMessages ?? []);
    }
    resumedMessages = await applyProviderSystemMessages(resumedMessages ?? [], agent.config.model) as any;
    if (adoptAgentVersion) {
      // The history keeps the old instructions (signed reasoning turns must
      // replay byte for byte), so the switch is a new user turn that says what
      // changed and carries the new instructions. It is stored as a part so
      // later resumes replay it too.
      const adopted = await buildFreshInstructions({ agent, agentFilePath, projectContext, recordLearningUsage: false });
      const note = agentUpdateNote(adoptAgentVersion.changes, adopted.instructions);
      resumedMessages = [...(resumedMessages ?? []), { role: 'user', content: note } as any];
      userMessage = note;
      const now = Date.now();
      await sessionManager.addPart(existingSessionId, found.agentId, message.id, {
        type: 'text',
        role: 'user',
        synthetic: true,
        text: note,
        time: { start: now, end: now },
      } as any);
      await sessionManager.updateSession(existingSessionId, found.agentId, {
        agent: { ...found.session.agent, snapshot: adoptAgentVersion.snapshot },
      });
    }
    if (userPrompt?.trim()) {
      resumedMessages = [
        ...(resumedMessages ?? []),
        { role: 'user', content: userPrompt.trim() } as any
      ];
      userMessage = userPrompt.trim();
    }
    // Last line of defence before the resumed history reaches a provider: a
    // trailing assistant turn is an accidental prefill and is a hard 400 on
    // Anthropic reasoning models. Whatever produced it (a rewound attempt whose
    // tail was not fully retired, a hand-edited session), a resume that can run
    // beats a resume that cannot.
    const guarded = ensureTrailingUserTurn(resumedMessages ?? []);
    if (guarded !== resumedMessages) {
      logger.debug('Resumed history ended on an assistant turn; appended a continuation user turn');
      resumedMessages = guarded;
    }
  } else {
    // Build system messages (Anthropic prompt, autonomous prompt, manager prompt if applicable)
    const systemMessagesResult = await buildSystemMessages({
      agent,
      isSubAgent: false,
      agentFilePath,
      projectRoot: projectContext?.projectRoot,
      stateRoot: projectContext?.stateRoot,
    });
    systemMessages = systemMessagesResult.messages;

    // Build user message by concatenating task and user prompts
    userMessage = userPrompt
      ? `${resolvedInstructions}\n\n${userPrompt}`
      : resolvedInstructions;
    cacheableUserMessage = userPrompt ? resolvedInstructions : undefined;
  }

  // Requested persistence is not optional: a run whose session cannot be
  // created must not continue untracked (its gates, WAL and snapshot all need
  // the session). Only a caller that supplies no SessionManager runs sessionless.
  if (!existingSessionId && sessionManager && projectContext) {
    const modelFallback = snapshotModelFallbackPolicy(agent.config);
    const { sessionID: createdSessionID, messageID } = await createSessionAndMessage({
      sessionManager,
      agent,
      ...(agentFilePath !== undefined && { agentFilePath }),
      systemMessages: systemMessages.map(m => m.content),
      task: resolvedInstructions,
      ...(userPrompt !== undefined && { userPrompt }),
      projectContext,
      version: packageVersion,
      ...(trigger && { trigger }),
      ...(newSessionId && { sessionId: newSessionId }),
      ...(preparedSession && { preparedSession: true }),
      config: {
        ...(agent.config.timeout !== undefined && { timeout: agent.config.timeout }),
        maxSteps,
        ...(agent.config.mcpServers && { mcpServers: Object.keys(agent.config.mcpServers) }),
        ...(agent.config.subagents && { subagents: agent.config.subagents.map(sa => ({
          path: sa.path,
          ...(sa.name && { name: sa.name })
        })) }),
        ...(effectiveSubagentModelOverride && { modelOverride: effectiveSubagentModelOverride }),
        ...(modelFallback && { modelFallback }),
      },
      isSubAgent: false,
    });

    sessionID = createdSessionID;
    assistantMsgID = messageID;
    owned.createdSession = { sessionManager, sessionID: createdSessionID, agentId };
    logger.debug(`Session created: ${sessionID}`);
  }

  if (sessionManager && sessionID) {
    await executionBudgetFor(abortSignal)?.bind(sessionManager, sessionID, agentId, !!existingSessionId && !rebuildMissingToolsSnapshot);
  }

  // Load all agent tools (MCP, configured, skill, store, sandbox)
  // Done after session creation so sandbox output dir uses the session ID
  const toolOutputArtifacts = sessionManager && sessionID && assistantMsgID
    ? {
        createStream: (toolName: string, metadata?: Record<string, unknown>) =>
          sessionManager.createToolOutputArtifactStream(sessionID, agentId, assistantMsgID, toolName, metadata),
      }
    : undefined;
  // Effect WAL: one append-only journal per session for tool executes and bash
  // spawn/exit records, written synchronously at the effect layer so it stays
  // complete even when a suspension abandons the stream consumer mid-step.
  const effectWal = new EffectWAL();
  // Live tool output (bash tails) for the session view. Created here because
  // tools are built now, bound later by the stream consumer that owns the tool
  // parts; unbound consumers simply drop tails.
  const liveToolOutput = createLiveToolOutputRelay();
  if (sessionManager && sessionID) {
    try {
      effectWal.bind(await sessionManager.getSessionDirectory(sessionID, agentId));
    } catch (error) {
      logger.debug(`Failed to bind effect WAL: ${(error as Error).message}`);
    }
  }
  const loadedTools = await loadAgentTools({
    agent,
    projectContext,
    agentDir: agentFilePath ? dirname(agentFilePath) : undefined,
    agentFilePath,
    mcpConnections: mcpClients,
    sessionId: sessionID,
    toolOutputArtifacts,
    effectAudit: effectWal,
    liveToolOutput,
  });
  owned.tools = loadedTools;

  // Load sub-agent tools if configured
  let subAgentTools: Record<string, ToolSet[string]> = {};
  if (agent.config.subagents && agent.config.subagents.length > 0) {
    const basePath = agentFilePath ? dirname(agentFilePath) : undefined;
    if (agentFilePath && verbose) {
      logger.debug(`[SubAgent] Agent file path: ${agentFilePath}`);
      logger.debug(`[SubAgent] Base path for sub-agents: ${basePath}`);
    }
    // Agent frontmatter is local to that agent. Only a model explicitly
    // supplied for this run cascades through delegation; passing the parent's
    // ordinary configured model here made every child's own `model:` dead.
    subAgentTools = await createSubAgentTools(
      agent.config.subagents,
      basePath,
      effectiveSubagentModelOverride,
      0,
      [],
      sessionManager,
      sessionID,
      agentId,
      projectContext,
      abortSignal,
      pluginManager
    );

    if (verbose) {
      logger.debug(`[SubAgent] Loaded ${Object.keys(subAgentTools).length} sub-agent tool(s)`);
    }
  }

  // Merge all tools (loadedTools.all contains MCP, configured, skill, store)
  let tools = { ...loadedTools.all, ...subAgentTools };

  if (sessionManager && sessionID) {
    if (existingSessionId) {
      let snapshot = await sessionManager.readToolsSnapshot(sessionID, agentId);
      if (!snapshot) {
        if (!rebuildMissingToolsSnapshot) {
          throw new Error(`Missing tools snapshot for session ${sessionID}`);
        }
        snapshot = createToolsSnapshot(tools);
        await sessionManager.writeToolsSnapshot(sessionID, agentId, snapshot);
        logger.warn(
          `Session ${sessionID} had no tools snapshot; rebuilt it from the current agent definition for this continuation`
        );
      }
      const refreshed = refreshStaleToolsSnapshot(snapshot, tools);
      if (refreshed) {
        snapshot = refreshed;
        if (typeof sessionManager.writeToolsSnapshot === 'function') {
          await sessionManager.writeToolsSnapshot(sessionID, agentId, snapshot);
        }
        logger.warn(`Session ${sessionID} paused under an older tool-schema format; rebuilt its tool schemas from the current build for this continuation`);
      }
      if (adoptAgentVersion) {
        // The new version's tools, plus stubs for any the run already knew
        // that the new version dropped: its history may still call them.
        const current = createToolsSnapshot(tools);
        const dropped = snapshot.tools.filter((tool) => !(tool.name in tools));
        snapshot = { ...snapshot, tools: [...current.tools, ...dropped] };
        await sessionManager.writeToolsSnapshot(sessionID, agentId, snapshot);
      }
      tools = bindToolsToSnapshot({ ...tools, ...loadedTools.legacyOutcomeTools }, snapshot);
      // A session suspended before `report_outcome` existed resumes with the
      // legacy pair from its snapshot, but the runtime prompt is rebuilt on
      // every resume and names only the new tool. Add it, and record it in
      // the snapshot so later resumes present the same list.
      // Snapshots with no outcome tool at all predate outcome tools entirely
      // and keep running without one, as they always have.
      const currentOutcome = loadedTools.all[REPORT_OUTCOME_TOOL];
      const hasLegacyOutcome = Object.keys(loadedTools.legacyOutcomeTools).some((name) => name in tools);
      if (hasLegacyOutcome && !(REPORT_OUTCOME_TOOL in tools) && currentOutcome) {
        tools = { ...tools, [REPORT_OUTCOME_TOOL]: currentOutcome };
        if (typeof sessionManager.writeToolsSnapshot === 'function') {
          await sessionManager.writeToolsSnapshot(sessionID, agentId, createToolsSnapshot(tools));
        }
      }
    } else {
      await sessionManager.writeToolsSnapshot(sessionID, agentId, createToolsSnapshot(tools));
    }
  }

  // Verify gate placement: judge each await_human payload before suspending.
  // Wrapped after the snapshot bind — the wrapper preserves name/schema, so
  // snapshots and resume are unaffected.
  if (agent.config.verify && tools.await_human) {
    const placements = resolveVerifyPlacements(agent.config.verify, true);
    if (placements.has('gate')) {
      // The toolset entry type is a union the AI SDK derives per-tool; the
      // wrapper only spreads the tool and replaces execute, so the cast is safe.
      tools.await_human = withGateVerify(tools.await_human as import('ai').Tool, {
        config: agent.config.verify,
        agentModel: agent.config.model,
        task: agent.instructions,
        agentFilePath,
        projectContext,
        abortSignal,
        sessionManager,
        sessionID,
        agentId,
        messageID: assistantMsgID,
      });
    }
  }

  if (Object.keys(tools).length > 0) {
    logger.debug(`Available tools: ${Object.keys(tools).join(', ')}`);
  }

  // Log step limit if it's non-default or in verbose mode
  if (maxSteps !== DEFAULT_MAX_STEPS || verbose) {
    logger.debug(`Max steps: ${maxSteps} (override via MAX_STEPS env var)`);
  }

  // Track subagent names for logging
  const subAgentNames = new Set(Object.keys(subAgentTools));

  // Release only the store lock. releaseLock is idempotent, so this can run
  // early (before the status flip) and again in cleanup.
  const releaseStoreLock = async () => {
    if (loadedTools.store) {
      await loadedTools.store.releaseLock();
    }
  };

  // Create cleanup function to release resources
  const cleanup = async () => {
    await releaseStoreLock();
    if (loadedTools.sandboxInstance) {
      await loadedTools.sandboxInstance.kill();
    }
  };

  return {
    tools,
    systemMessages,
    userMessage,
    ...(cacheableUserMessage !== undefined && { cacheableUserMessage }),
    ...(resumedMessages && { messages: resumedMessages }),
    maxSteps,
    subAgentNames,
    sessionID,
    assistantMsgID,
    ...(priorTokens && { priorTokens }),
    agentId,
    runOutcome: loadedTools.runOutcome,
    ...(loadedTools.agentSourceSubmission && { agentSourceSubmission: loadedTools.agentSourceSubmission }),
    ...(loadedTools.projectSuggestionsSubmission && {
      projectSuggestionsSubmission: loadedTools.projectSuggestionsSubmission,
    }),
    ...(loadedTools.agentRevisionSubmission && {
      agentRevisionSubmission: loadedTools.agentRevisionSubmission,
    }),
    doomLoopDetector,
    effectWal,
    liveToolOutput,
    cleanup,
    releaseStoreLock,
    learningsApplied,
    learningsStored,
    learningsCap,
    learningsInjectedIds
  };
}
