import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initStorage } from '../src/storage';
import { SessionManager } from '../src/session';
import { parseAgent, type ParsedAgent } from '../src/parser';
import { createSessionAndMessage } from '../src/runner/session-helper';
import {
  agentSourceHash,
  agentUpdateFor,
  describeAgentChange,
  loadAgentForSession,
} from '../src/runner/agent-version';
import { prepareAgentExecution } from '../src/runner/preparation';

const V1 = `---
model: openai:gpt-4.1
verify: "Every claim comes from a tool result"
---
Write the weekly newsletter.
`;

const V2 = `---
model: openai:gpt-4.1
verify: "Every claim comes from a tool result; no filler"
---
Write the weekly newsletter. Say how long the quiz takes.
`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function startedRun(isSubAgent = false) {
  const root = await mkdtemp(join(tmpdir(), 'agentuse-agent-version-'));
  const oldXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = join(root, 'state');
  cleanups.push(async () => {
    if (oldXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = oldXdg;
    await rm(root, { recursive: true, force: true });
  });
  await initStorage(root);
  const manager = new SessionManager();
  const path = join(root, 'newsletter.agentuse');
  await writeFile(path, V1);
  const agent = await parseAgent(path);
  const { sessionID } = await createSessionAndMessage({
    sessionManager: manager,
    agent,
    agentFilePath: path,
    systemMessages: ['SYSTEM'],
    task: agent.instructions,
    projectContext: { projectRoot: root, stateRoot: root, cwd: root },
    version: 'test',
    ...(isSubAgent && { isSubAgent }),
  });
  const found = await manager.findSession(sessionID);
  return { root, path, manager, sessionID, session: found!.session };
}

describe('agent version a resumed run uses', () => {
  it('saves the agent file when a run starts', async () => {
    const { session } = await startedRun();
    expect(session.agent.snapshot?.content).toBe(V1);
    expect(session.agent.snapshot?.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('saves it for a subagent too, since it pauses and resumes the same way', async () => {
    const { path, session } = await startedRun(true);
    await writeFile(path, V2);
    expect((await loadAgentForSession(session)).agent.instructions).toBe('Write the weekly newsletter.');
  });

  it('keeps the saved copy for everything by default, judge rules included', async () => {
    const { path, session } = await startedRun();
    await writeFile(path, V2);
    const { agent, adopted } = await loadAgentForSession(session);
    expect(agent.instructions).toBe('Write the weekly newsletter.');
    expect(JSON.stringify(agent.config.verify)).not.toContain('no filler');
    expect(adopted).toBeUndefined();
  });

  it('switches to the live file as a whole when the reviewer chooses the new version', async () => {
    const { path, session } = await startedRun();
    await writeFile(path, V2);
    const { agent, adopted } = await loadAgentForSession(session, 'latest');
    expect(agent.instructions).toContain('Say how long the quiz takes.');
    expect(adopted?.changes).toEqual(['the instructions', 'judge rules']);
    expect(adopted?.snapshot.content).toBe(V2);
  });

  it('reports no switch when the file did not change', async () => {
    const { session } = await startedRun();
    const { adopted } = await loadAgentForSession(session, 'latest');
    expect(adopted).toBeUndefined();
    expect(await agentUpdateFor(session.agent)).toBeUndefined();
  });

  it('tells the card what changed since the run started', async () => {
    const { path, session } = await startedRun();
    await writeFile(path, V2);
    expect(await agentUpdateFor(session.agent)).toEqual({ changes: ['the instructions', 'judge rules'], version: agentSourceHash(V2) });
  });

  it('reads the live file for older runs that saved no copy', async () => {
    const { path, session } = await startedRun();
    await writeFile(path, V2);
    const { snapshot: _dropped, ...legacyAgent } = session.agent;
    const { agent, adopted } = await loadAgentForSession({ ...session, agent: legacyAgent });
    expect(agent.instructions).toContain('Say how long the quiz takes.');
    expect(adopted).toBeUndefined();
    expect(await agentUpdateFor(legacyAgent)).toBeUndefined();
  });

  it('names changed settings in plain words', () => {
    expect(describeAgentChange(V1, V1.replace('gpt-4.1', 'gpt-5'))).toEqual(['model']);
    expect(describeAgentChange('---\nmodel: a\n---\nx', '---\nmodel: a\ntools:\n  bash: true\n---\nx')).toEqual(['tools']);
  });
});

describe('a run switching to the new version', () => {
  it('is told what changed, gets the new tools, and keeps stubs for dropped ones', async () => {
    const parts: any[] = [];
    const sessionUpdates: any[] = [];
    const toolSnapshots: any[] = [];
    const snapshot = { content: V2, hash: 'new-hash' };
    const sessionManager = {
      findSession: async () => ({
        agentId: 'newsletter',
        session: { model: 'openai:gpt-4.1', config: {}, agent: { id: 'newsletter', name: 'newsletter', isSubAgent: false, snapshot: { content: V1, hash: 'old-hash' } } },
      }),
      getPrimaryMessage: async () => ({
        id: 'message-1',
        user: { prompt: { task: 'Write the weekly newsletter.' } },
        assistant: { system: [], tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
      }),
      updateMessage: async () => {},
      updateSession: async (_id: string, _agent: string, update: any) => { sessionUpdates.push(update); },
      addPart: async (_id: string, _agent: string, _message: string, part: any) => { parts.push(part); },
      readContextSnapshot: async () => null,
      getMessageParts: async () => [],
      readToolsSnapshot: async () => ({ tools: [{ name: 'old_tool', inputSchema: { type: 'object' } }] }),
      writeToolsSnapshot: async (_id: string, _agent: string, written: any) => { toolSnapshots.push(written); },
    };
    const prepared = await prepareAgentExecution({
      agent: { name: 'newsletter', instructions: 'Write the weekly newsletter. Say how long the quiz takes.', config: { model: 'openai:gpt-4.1' } } as ParsedAgent,
      mcpClients: [],
      sessionManager: sessionManager as any,
      existingSessionId: 'session-1',
      prebuiltMessages: [{ role: 'user', content: 'Write the weekly newsletter.' }],
      adoptAgentVersion: { changes: ['the instructions'], snapshot },
    });
    try {
      const last = prepared.messages?.at(-1) as any;
      expect(last.role).toBe('user');
      expect(last.content).toContain('What changed: the instructions.');
      expect(last.content).toContain('Say how long the quiz takes.');
      expect(parts).toHaveLength(1);
      expect(parts[0]).toMatchObject({ type: 'text', role: 'user', synthetic: true });
      expect(sessionUpdates[0].agent.snapshot).toEqual(snapshot);
      const names = toolSnapshots.at(-1).tools.map((tool: any) => tool.name);
      expect(names).toContain('old_tool');
      expect(names.length).toBeGreaterThan(1);
      expect(Object.keys(prepared.tools)).toContain('old_tool');
    } finally {
      await prepared.cleanup();
    }
  });
});
