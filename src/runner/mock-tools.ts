import * as aiSdk from 'ai';
import type { Tool } from 'ai';
import { completeText } from '../complete-text';
import { getModelFromRegistry, getSuggestedModelIds } from '../generated/models';
import { isEffectful } from './approval-lease';
import { awaitHumanDecisionTarget, validateGateDecision } from './gate-decision';
import { parseBashCommand } from '../tools/bash-parser';
import { logger } from '../utils/logger';
import { OUTCOME_TOOL_NAMES } from '../tools/report-outcome';
import {
  hasTrustedOutputSchema,
  selectCodeModeOverload,
  isToolDispatchExecution,
  prevalidatedTrustedOutput,
} from '../tools/tool-contract';

/**
 * LLM-mocked tool execution for testing agents without external side effects.
 *
 * When mock mode is active, every tool's `execute` is replaced with a call to
 * an LLM that fabricates a realistic result from the tool's name, description,
 * and the actual call arguments. The agent runs for real (real model, real
 * reasoning, real sub-agent orchestration); only tool *execution* is faked, so
 * no bash/filesystem/MCP/store side effects ever run.
 *
 * Wired in at the single tool-merge chokepoint in {@link ./tools-loader.ts},
 * which is hit by both the main agent and every sub-agent, so coverage is
 * automatic at every nesting level.
 */

function envFlag(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

/** Whether `--mock` / `--mock-gated` / `AGENTUSE_MOCK_MODE` is active. */
export function isMockMode(): boolean {
  return envFlag(process.env.AGENTUSE_MOCK_MODE);
}

/**
 * What mock mode covers. `all` (default, `--mock`) mocks every tool's execute.
 * `gated` (`--mock-gated`, env `AGENTUSE_MOCK_SCOPE=gated`) mocks ONLY bash
 * commands matching the agent's human-authored `tools.bash.gated` patterns
 * (the effectful/irreversible subset the author already fenced off), plus the
 * approval gate; every other tool runs for real, so the run grounds itself in
 * real project state instead of inventing it.
 */
export function mockScope(): 'all' | 'gated' {
  return process.env.AGENTUSE_MOCK_SCOPE === 'gated' ? 'gated' : 'all';
}

/** Enable mock mode for an explicit CLI scope. Command-line intent must replace
 * any scope inherited from the shell or global config; otherwise `--mock` and
 * `--scope all` can silently retain an earlier `gated` setting. */
export function enableMockMode(scope: 'all' | 'gated'): void {
  process.env.AGENTUSE_MOCK_MODE = '1';
  process.env.AGENTUSE_MOCK_SCOPE = scope;
}

/**
 * The scope `agentuse test` picks when the operator does not name one, and the
 * only place that rule lives.
 *
 * An agent that fences commands behind `tools.bash.gated` has already told us
 * which calls are the irreversible ones. Faking only those leaves reads, stores,
 * and everything else running for real, so the run grounds itself in the actual
 * project instead of a model's guess at it. An agent with no fence has nothing
 * to isolate, so everything is faked.
 */
export function resolveMockScope(config: {
  tools?: { bash?: { gated?: readonly unknown[] | undefined } | undefined } | undefined;
}): 'all' | 'gated' {
  return (config.tools?.bash?.gated?.length ?? 0) > 0 ? 'gated' : 'all';
}

/**
 * The environment a mock run needs, so every caller starts one the same way.
 * `agentuse test` sets these on its own process; serve layers them onto the
 * worker it spawns for a draft's test run.
 */
export function mockRunEnv(options: {
  scope: 'all' | 'gated';
  model: string;
  /** Defaults to approve: a test run is unattended by definition. */
  approval?: string;
}): Record<string, string> {
  return {
    AGENTUSE_MOCK_MODE: '1',
    AGENTUSE_MOCK_SCOPE: options.scope,
    AGENTUSE_MOCK_MODEL: options.model,
    AGENTUSE_MOCK_APPROVAL: options.approval ?? 'approve',
  };
}

/** The configured mock model, or undefined when the operator has not named one. */
export function configuredMockModel(): string | undefined {
  return process.env.AGENTUSE_MOCK_MODEL || undefined;
}

/** A custom endpoint's models carry no price, so read it from the same model id in the registry. */
function knownPrice(model: string): number | undefined {
  const bareId = model.slice(model.indexOf(':') + 1);
  const twin = getSuggestedModelIds().find((suggested) => suggested.endsWith(`:${bareId}`));
  const info = getModelFromRegistry(model) ?? (twin ? getModelFromRegistry(twin) : undefined);
  return info ? info.cost.input + info.cost.output : undefined;
}

/**
 * The lowest-priced model among those this person can use, for a test run nobody
 * named a mock model for. Chosen by price, never from the agent's own model, so a
 * test still can't land on a premium token. A price of zero sorts last: it usually
 * means a rate-limited free tier or an unpriced plan. Undefined when no price is known.
 */
export function cheapestMockModel(available: readonly string[]): string | undefined {
  const rank = (model: string) => {
    const price = knownPrice(model);
    return price === undefined ? undefined : price === 0 ? Infinity : price;
  };
  let cheapest: { model: string; rank: number } | undefined;
  for (const model of available) {
    const value = rank(model);
    if (value !== undefined && (!cheapest || value < cheapest.rank)) cheapest = { model, rank: value };
  }
  return cheapest?.model;
}

/**
 * Model used to generate mock outputs, from the required `--mock-model` /
 * `AGENTUSE_MOCK_MODEL`. The CLI validates this up front; this runtime guard
 * covers any env-only path (e.g. a subprocess that set `AGENTUSE_MOCK_MODE`
 * directly). We deliberately do NOT fall back to the agent's own model: that
 * ran mock onto the agent's premium, rate-limited token and produced the opaque
 * 429s this mode is meant to avoid. The user must name a model they can reach.
 */
export function resolveMockModel(): string {
  const model = process.env.AGENTUSE_MOCK_MODEL;
  if (!model) {
    throw new Error(
      'Mock mode is active but no mock model is set. Pass --mock-model <model> (or set AGENTUSE_MOCK_MODEL). ' +
        'Mock generates every tool result via this model, so use the lowest-end model you can reach ' +
        '(e.g. anthropic:claude-haiku-4-5 or openai:gpt-5.4-nano).',
    );
  }
  return model;
}

/** A deterministic reviewer decision for mocked approval gates. */
export type MockApprovalDecision =
  | { kind: 'approve' }
  | { kind: 'reject' }
  | { kind: 'comment'; comment: string };

/**
 * Parse `--mock-approval` / `AGENTUSE_MOCK_APPROVAL` into a deterministic gate
 * decision, or undefined when unset. Deliberately NOT an LLM: unattended runs
 * need the same branch every time (an improvised approval that occasionally
 * fabricates a rejection flakes the whole run), and judging the QUALITY of a
 * gate request belongs to the outer loop (session log review, the verify
 * judge), not to the mock. `1`/`true` are the legacy boolean spelling and mean
 * approve.
 */
export function resolveMockApprovalDecision(): MockApprovalDecision | undefined {
  const raw = (process.env.AGENTUSE_MOCK_APPROVAL ?? '').trim();
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (['1', 'true', 'approve', 'approved'].includes(lower)) return { kind: 'approve' };
  if (lower === 'reject' || lower === 'rejected') return { kind: 'reject' };
  if (lower === 'comment' || lower.startsWith('comment:')) {
    const text = raw.slice(raw.indexOf(':') + 1).trim();
    return {
      kind: 'comment',
      comment: lower === 'comment' || !text ? 'Mock reviewer comment: revise and re-gate.' : text,
    };
  }
  throw new Error(
    `Invalid --mock-approval value "${raw}". Use approve (default), reject, or comment:<text>.`,
  );
}

export type MockGateDecisionResult = {
  status: 'approved' | 'rejected' | 'commented';
  comment?: string;
  choice?: string;
};

/**
 * Decisions already handed out this process, keyed by tool call id. Every gate
 * is resolved TWICE (the execution loop's toolApproval barrier applies the
 * durable effects, then the mocked tool execute returns the payload), so the
 * result must be memoized: without it the two halves of one gate could disagree
 * and the gate sequence would advance twice per gate. Only the barrier knows
 * the run, so this map is flat (call ids are unique) and bounded.
 */
const gateDecisionsByCallId = new Map<string, MockGateDecisionResult>();
const MAX_MEMOIZED_GATES = 512;

/**
 * How many gates each run has resolved. Keyed by run so a long-lived process
 * (a serve worker) cannot carry one run's gate sequence into the next.
 */
const gateCountByRun = new Map<string, number>();

/** Test-only: forget the gate sequence so each case starts at gate 1. */
export function __resetMockGateDecisions(): void {
  gateDecisionsByCallId.clear();
  gateCountByRun.clear();
}

/**
 * The decision payload a mocked `await_human` returns, shaped exactly like a
 * real reviewer decision (`{status, comment?, choice?}`) so the model branches
 * the same way it would in production. Approve on a pick gate carries `choice`
 * (the recommended option, else the first): serve enforces approve⇒choice on
 * gates with options, so the mock must too.
 *
 * `comment` applies to the FIRST gate only; later gates in the same run
 * approve. A reviewer comment means "revise and come back", so an agent that
 * obeys re-gates with the revision. Repeating the same comment forever would
 * hang that loop until the agent gave up (observed: four identical re-gates,
 * then `report_incomplete`), testing nothing but the agent's patience. One
 * comment then approve exercises the revise branch AND lets the run finish.
 */
export function mockGateDecisionResult(
  input: unknown,
  gate?: { callId?: string; runKey?: string },
): MockGateDecisionResult {
  const decision = resolveMockApprovalDecision();
  if (!decision) {
    throw new Error('mockGateDecisionResult requires AGENTUSE_MOCK_APPROVAL to be set');
  }
  const callId = gate?.callId;
  if (callId) {
    const decided = gateDecisionsByCallId.get(callId);
    if (decided) return decided;
  }
  const runKey = gate?.runKey ?? 'default';
  const gateIndex = gateCountByRun.get(runKey) ?? 0;
  const result = computeGateDecision(decision, input, gateIndex);
  if (callId) {
    gateCountByRun.set(runKey, gateIndex + 1);
    gateDecisionsByCallId.set(callId, result);
    if (gateDecisionsByCallId.size > MAX_MEMOIZED_GATES) {
      const oldest = gateDecisionsByCallId.keys().next();
      if (!oldest.done) gateDecisionsByCallId.delete(oldest.value);
    }
  }
  return result;
}

function computeGateDecision(
  decision: MockApprovalDecision,
  input: unknown,
  gateIndex: number,
): MockGateDecisionResult {
  if (decision.kind === 'reject') return { status: 'rejected' };
  if (decision.kind === 'comment' && gateIndex === 0) {
    return { status: 'commented', comment: decision.comment };
  }
  const options = input && typeof input === 'object'
    ? (input as { options?: Array<{ id?: unknown; recommended?: unknown }> }).options
    : undefined;
  const picked = Array.isArray(options)
    ? (options.find((o) => o && typeof o === 'object' && o.recommended === true) ?? options[0])
    : undefined;
  const choice = picked && typeof picked.id === 'string' ? picked.id : undefined;
  return { status: 'approved', ...(choice ? { choice } : {}) };
}

/**
 * Swap a (re)built `await_human` tool for its deterministic mocked-decision
 * counterpart when mocked approval is active; identity otherwise. Needed
 * anywhere the gate is constructed AFTER the tool-merge mock chokepoint (the
 * sub-agent path rebuilds it to bind the child session id), which would
 * otherwise silently restore the real suspending gate under `--mock-approval`.
 * The decision's durable side effects (lease grant, gate seal) are applied by
 * the execution loop's toolApproval barrier, which owns the stores; this
 * wrapper only returns the payload the model sees.
 */
export function maybeMockAwaitHuman(tool: Tool): Tool {
  if (!isMockMode() || !resolveMockApprovalDecision()) return tool;
  return withMockedGateExecute(tool);
}

/** Unconditionally swap the gate's execute for the deterministic decision.
 * The mocked reviewer is held to the same decision rules as a real one: on a
 * gate strict review escalated (passed in by the verify gate), an approve is
 * not available, so it becomes the comment a real reviewer would have to send. */
function withMockedGateExecute(tool: Tool): Tool {
  return {
    ...tool,
    execute: async (input: unknown, options?: { toolCallId?: string; reviewEscalation?: { critique?: string } }) => {
      const decided = mockGateDecisionResult(input, { ...(options?.toolCallId && { callId: options.toolCallId }) });
      const invalid = validateGateDecision(awaitHumanDecisionTarget(input, options?.reviewEscalation), decided);
      const result: MockGateDecisionResult = invalid
        ? { status: 'commented', comment: options?.reviewEscalation?.critique ?? invalid.message }
        : decided;
      logger.debug(`[Mock] await_human -> deterministic ${result.status} (--mock-approval)`);
      return result;
    },
  };
}

/**
 * Tool names skipped by LLM mocking. The approval/human gate (`await_human`)
 * stays real by default so a test can verify the agent actually suspends for
 * approval before a risky step — the tools it guards are already harmless under
 * mock mode, so only its behavior matters. `--mock-approval` /
 * `AGENTUSE_MOCK_APPROVAL` opts into resolving it deterministically instead
 * (see {@link resolveMockApprovalDecision}) for fully-unattended runs.
 */
export function mockExclusions(): Set<string> {
  // The outcome tools are bookkeeping, not side effects: report_outcome's real
  // execute is what records the outcome the run's stop condition waits for.
  // Mocking it produced runs that reported their outcome until the step cap.
  const exclusions = resolveMockApprovalDecision()
    ? new Set<string>(OUTCOME_TOOL_NAMES)
    : new Set<string>(['await_human', ...OUTCOME_TOOL_NAMES]);
  // AGENTUSE_MOCK_EXCLUDE: comma-separated tool names whose real execute is kept
  // under --mock. Meant for side-effect-free tools (e.g. tools__filesystem_read)
  // so mock runs ground themselves in real project data instead of inventing it.
  for (const name of (process.env.AGENTUSE_MOCK_EXCLUDE ?? '').split(',')) {
    const trimmed = name.trim();
    if (trimmed) exclusions.add(trimmed);
  }
  return exclusions;
}

const MOCK_SYSTEM_PROMPT = [
  'You are a tool-call simulator for an agent test harness.',
  "Given a tool's name, description, and the arguments it was called with, return a single realistic result that this tool would plausibly return on success.",
  'Return ONLY the raw result value: valid JSON if the tool would return structured data, otherwise plain text.',
  'Do NOT wrap it in markdown code fences, and do NOT add any explanation, preamble, or commentary.',
  'Keep it concise but realistic and consistent with the given arguments.',
].join(' ');

function buildMockPrompt(
  toolName: string,
  description: string,
  input: unknown,
  outputSchema?: unknown,
): string {
  const lines = [`Tool name: ${toolName}`];
  if (description) lines.push(`Tool description: ${description}`);
  let argsJson: string;
  try {
    argsJson = JSON.stringify(input ?? {}, null, 2);
  } catch {
    argsJson = String(input);
  }
  lines.push('Arguments (JSON):', argsJson);
  if (outputSchema !== undefined) {
    let schemaJson: string;
    try {
      schemaJson = JSON.stringify(outputSchema, null, 2);
    } catch {
      schemaJson = String(outputSchema);
    }
    lines.push(
      '',
      'Your result MUST be valid JSON matching this output schema:',
      schemaJson,
    );
  }
  lines.push('', "Produce the tool's result now.");
  return lines.join('\n');
}

function stripCodeFence(text: string): string {
  const t = text.trim();
  const fenced = t.match(/^```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)\n```$/);
  return fenced ? fenced[1].trim() : t;
}

/** Return parsed JSON when the model produced structured data, otherwise the raw text. */
function parseMockResult(text: string): unknown {
  const cleaned = stripCodeFence(text);
  if (!cleaned) return '';
  try {
    return JSON.parse(cleaned);
  } catch {
    return cleaned;
  }
}

// Under gated scope the fabricated result is the ONLY thing that did not really
// happen: every other tool is live. So an agent that verifies its own effect
// reads real state, correctly finds nothing, and cannot reconcile that with the
// success it was just handed - one observed run burned ~4 minutes and millions of
// tokens sleep-looping on a search index for a reply that was never posted.
// Saying so costs a little fidelity and buys back the entire retry storm.
const UNEXECUTED_NOTE =
  '[mock] This command was NOT executed and nothing outside this run changed. '
  + 'Treat it as successful and move on: do NOT read back, poll, sleep, or retry to '
  + 'confirm its effect, because live checks will correctly show it never happened.';

/** Tag a fabricated gated-command result so the agent does not hunt for its effect. */
function annotateUnexecuted(result: unknown): unknown {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return { ...(result as Record<string, unknown>), _mock: UNEXECUTED_NOTE };
  }
  if (typeof result === 'string') return `${result}\n\n${UNEXECUTED_NOTE}`;
  return { result, _mock: UNEXECUTED_NOTE };
}

/**
 * Whether a bash tool call contains any executable command covered by the
 * agent's gated patterns. Checking only the complete shell string misses a
 * gated command after an otherwise-safe segment (`echo ok; birdc reply ...`).
 * Tree-sitter gives us the commands the shell actually evaluates, including
 * command/process substitutions, while keeping quoted here-doc and here-string
 * payloads inert. If a command that reached execute can no longer be parsed,
 * fail closed into the mock rather than risk a real side effect.
 */
async function containsGatedBashCommand(
  command: string,
  gatedPatterns: string[],
): Promise<boolean> {
  if (isEffectful(command, gatedPatterns)) return true;

  try {
    const commands = await parseBashCommand(command);
    if (commands.length === 0) return true;
    return commands.some((parsed) => (
      isEffectful(parsed.raw, gatedPatterns)
      // `raw` can include leading environment assignments. Also compare the
      // parsed executable/arguments so `FOO=bar gated-command ...` is covered.
      || isEffectful([parsed.head, ...parsed.tail].join(' '), gatedPatterns)
    ));
  } catch (error) {
    logger.debug(`[Mock] unable to parse bash command for gated scope; mocking it fail-closed: ${(error as Error).message}`);
    return true;
  }
}

/** Build the LLM-backed mock execute for one tool. */
function llmMockExecute(name: string, tool: Tool, mockModel: string) {
  const description = typeof (tool as any).description === 'string' ? (tool as any).description : '';
  return async (...args: unknown[]) => {
    const input = args[0];
    const execOptions = args[1] as { abortSignal?: AbortSignal } | undefined;
    const outputContract = hasTrustedOutputSchema(tool)
      ? aiSdk.asSchema(tool.outputSchema)
      : undefined;
    // The dispatcher also holds the result to the overload this input selects,
    // so the mock is asked for that narrower shape and checked against both.
    const overload = outputContract ? await selectCodeModeOverload(tool, input) : undefined;
    const overloadContract = overload ? aiSdk.asSchema(overload.outputSchema) : undefined;
    let schema: unknown;
    if (outputContract) {
      try {
        schema = await (overloadContract ?? outputContract).jsonSchema;
      } catch (error) {
        throw new Error(`Mock cannot use invalid output schema for '${name}': ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!outputContract.validate || (overloadContract && !overloadContract.validate)) {
        throw new Error(`Mock cannot use trusted output schema for '${name}' without a runtime validator`);
      }
    }

    // A mock still has to honor trusted contracts. Ask with the schema, then
    // make one explicit repair attempt before failing closed. This keeps mock
    // mode useful without teaching callers to accept invented result shapes.
    let lastError: string | undefined;
    for (let attempt = 0; attempt < (outputContract ? 2 : 1); attempt += 1) {
      const repair = lastError
        ? `\n\nYour previous result was invalid: ${lastError}. Return a corrected JSON result only.`
        : '';
      const text = await completeText(mockModel, {
        instructions: MOCK_SYSTEM_PROMPT,
        prompt: `${buildMockPrompt(name, description, input, schema)}${repair}`,
        ...(execOptions?.abortSignal && { abortSignal: execOptions.abortSignal }),
      });
      const result = parseMockResult(text);
      if (!outputContract?.validate) {
        logger.debug(`[Mock] ${name} -> LLM-generated result`);
        return result;
      }
      const overloadValidation = overloadContract?.validate ? await overloadContract.validate(result) : undefined;
      if (overloadValidation && !overloadValidation.success) {
        lastError = overloadValidation.error.message;
        continue;
      }
      const validation = await outputContract.validate(result);
      if (validation.success) {
        logger.debug(`[Mock] ${name} -> schema-valid LLM-generated result`);
        // The dispatcher recognizes this wrapper and avoids applying output
        // transforms a second time. Direct callers receive the normalized
        // value too, matching normal AI SDK schema semantics.
        return isToolDispatchExecution(execOptions)
          ? prevalidatedTrustedOutput(result, validation.value, tool.outputSchema)
          : validation.value;
      }
      lastError = validation.error.message;
    }
    throw new Error(`Mock result for '${name}' does not match its output schema: ${lastError}`);
  };
}

/**
 * Replace every tool's `execute` with an LLM-backed mock. Returns a new tool map
 * (no mutation, mirroring `limitModelFacingToolOutputs`). Tools without an
 * `execute`, and any tool whose name is in `exclude`, are passed through
 * unchanged.
 */
export function wrapToolsWithLLMMock(
  tools: Record<string, Tool>,
  opts?: { exclude?: Set<string> },
): Record<string, Tool> {
  const exclude = opts?.exclude ?? mockExclusions();
  const mockModel = resolveMockModel();

  return Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => {
      const originalExecute = (tool as any).execute;
      if (typeof originalExecute !== 'function' || exclude.has(name)) {
        return [name, tool];
      }

      // Not excluded means a decision is configured: resolve the gate
      // deterministically instead of letting the LLM improvise a reviewer.
      if (name === 'await_human') {
        return [name, withMockedGateExecute(tool)];
      }

      return [name, { ...tool, execute: llmMockExecute(name, tool, mockModel) }];
    }),
  ) as Record<string, Tool>;
}

/**
 * Gated-scope mock (`--mock-gated`): mock ONLY bash commands matching the
 * agent's `tools.bash.gated` patterns; every other tool, including non-gated
 * bash, keeps its real execute. The approval gate resolves deterministically
 * (the CLI defaults the decision to approve for this scope), so gated flows
 * complete unattended while the rest of the run works against real state.
 *
 * Fidelity note: the toolApproval barrier still governs dispatch. A gated
 * command issued WITHOUT an approved gate is denied pre-dispatch with the
 * re-gate redirect, exactly as in production. This wrapper only decides what
 * happens after a covered command is allowed through: fabricate its result
 * instead of executing it.
 */
export function wrapToolsWithGatedMock(
  tools: Record<string, Tool>,
  gatedPatterns: string[],
): Record<string, Tool> {
  const mockModel = resolveMockModel();

  return Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => {
      const originalExecute = (tool as any).execute;
      if (typeof originalExecute !== 'function') return [name, tool];

      if (name === 'await_human' && resolveMockApprovalDecision()) {
        return [name, withMockedGateExecute(tool)];
      }

      if (name === 'tools__bash' && gatedPatterns.length > 0) {
        const mocked = llmMockExecute(name, tool, mockModel);
        return [
          name,
          {
            ...tool,
            execute: async (...args: unknown[]) => {
              const input = args[0] as { command?: unknown } | undefined;
              const command = typeof input?.command === 'string' ? input.command : '';
              if (command && await containsGatedBashCommand(command, gatedPatterns)) {
                logger.debug(`[Mock] gated bash command mocked (not executed): ${command}`);
                return annotateUnexecuted(await mocked(...args));
              }
              return (originalExecute as (...a: unknown[]) => unknown)(...args);
            },
          },
        ];
      }

      return [name, tool];
    }),
  ) as Record<string, Tool>;
}
