import { createHash } from 'crypto';
import { readFile } from 'fs/promises';
import { isDeepStrictEqual } from 'util';
import { parseAgent, parseAgentContent, parsedAgentSource, type ParsedAgent } from '../parser';
import type { SessionInfo } from '../session/types';
import { agentBaseName } from '../utils/agent-name';
import { parseFrontmatter } from '../utils/frontmatter';

/**
 * Which agent definition a resumed or continued run uses.
 *
 * A run saves its agent file when it starts. By default a resume keeps using
 * that saved copy for everything: instructions, skills, tools and judge rules.
 * Before this, a resume replayed the old instructions but re-read judge rules
 * and tools from the live file, so the run and its judge could disagree.
 * `latest` is the reviewer's explicit "use the new version": the run switches
 * to the live file as a whole and is told what changed.
 */
export type AgentVersionChoice = 'saved' | 'latest';

export type AgentSnapshot = NonNullable<SessionInfo['agent']['snapshot']>;

export interface AgentVersionChange {
  /** Plain-language list of what differs, e.g. "the instructions", "judge rules". */
  changes: string[];
  snapshot: AgentSnapshot;
}

export interface LoadedSessionAgent {
  agent: ParsedAgent;
  /** Set when `latest` was chosen and the live file differs from the saved copy. */
  adopted?: AgentVersionChange;
}

export function agentSourceHash(content: string): string {
  return createHash('sha256').update(content, 'utf-8').digest('hex');
}

export function agentSnapshotOf(agent: ParsedAgent): AgentSnapshot | undefined {
  const content = parsedAgentSource(agent);
  return content === undefined ? undefined : { content, hash: agentSourceHash(content) };
}

export function isAgentVersionChoice(value: unknown): value is AgentVersionChoice {
  return value === 'saved' || value === 'latest';
}

const FIELD_LABELS: Record<string, string> = {
  verify: 'judge rules',
  tools: 'tools',
  skills: 'skills',
  model: 'model',
  mcpServers: 'connected apps',
  subagents: 'helper agents',
  learning: 'learning settings',
  store: 'store',
  schedule: 'schedule',
  timeout: 'time limit',
  maxSteps: 'step limit',
};

/** What differs between two versions of an agent file, in words a card can show. */
export function describeAgentChange(before: string, after: string): string[] {
  const a = parseFrontmatter(before);
  const b = parseFrontmatter(after);
  const changes: string[] = [];
  if (a.content.trim() !== b.content.trim()) changes.push('the instructions');
  const beforeData = (a.data ?? {}) as Record<string, unknown>;
  const afterData = (b.data ?? {}) as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(beforeData), ...Object.keys(afterData)])];
  for (const key of keys) {
    if (isDeepStrictEqual(beforeData[key], afterData[key])) continue;
    const label = FIELD_LABELS[key] ?? key;
    if (!changes.includes(label)) changes.push(label);
  }
  return changes;
}

async function readLiveSource(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf-8');
  } catch {
    return undefined;
  }
}

/**
 * Whether the agent file on disk differs from the copy this run saved.
 * Undefined for runs that saved no copy (older runs) or whose file is gone.
 */
export async function agentUpdateFor(
  agent: Pick<SessionInfo['agent'], 'filePath' | 'snapshot'>,
): Promise<{ changes: string[]; version: string } | undefined> {
  if (!agent.snapshot || !agent.filePath) return undefined;
  const live = await readLiveSource(agent.filePath);
  if (live === undefined) return undefined;
  const version = agentSourceHash(live);
  if (version === agent.snapshot.hash) return undefined;
  const changes = describeAgentChange(agent.snapshot.content, live);
  return { changes: changes.length > 0 ? changes : ['formatting'], version };
}

/**
 * The agent a resumed or continued run uses. Older runs that saved no copy
 * read the live file, as they always have.
 */
export async function loadAgentForSession(
  session: Pick<SessionInfo, 'id' | 'agent'>,
  choice: AgentVersionChoice = 'saved',
): Promise<LoadedSessionAgent> {
  const { filePath, snapshot } = session.agent;
  if (snapshot && choice === 'saved') {
    const name = filePath ? agentBaseName(filePath) : session.agent.name;
    return { agent: parseAgentContent(snapshot.content, name) };
  }
  if (!filePath) {
    throw new Error(`Session ${session.id} records no agent file to continue from`);
  }
  const agent = await parseAgent(filePath);
  const live = agentSnapshotOf(agent);
  if (!snapshot || !live || live.hash === snapshot.hash) return { agent };
  const changes = describeAgentChange(snapshot.content, live.content);
  return { agent, adopted: { changes: changes.length > 0 ? changes : ['formatting'], snapshot: live } };
}

/**
 * The note a run gets when it switches to the new version. It carries the new
 * instructions in full: the original ones stay in the history, so the run
 * needs to be told plainly which set now applies.
 */
export function agentUpdateNote(changes: string[], instructions: string): string {
  return [
    `The agent was updated while this run was paused. What changed: ${changes.join(', ')}.`,
    'From here on, follow the updated instructions below instead of the earlier ones. Your tools and checks now follow the new version too. Keep the work already done unless the new instructions say otherwise.',
    '<updated-instructions>',
    instructions,
    '</updated-instructions>',
  ].join('\n\n');
}
