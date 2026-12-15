import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { SessionManager } from '../src/session';
import { initStorage } from '../src/storage';
import { getApprovalInfoUncached } from '../src/worker/approval';

type NewPart = Parameters<SessionManager['addPart']>[3];

const gate = (status: 'approved' | 'rejected' | 'comment') => ({
  type: 'tool', callID: 'call-gate', tool: 'await_human',
  state: {
    status: 'completed', input: { prompt: 'Send the email?' }, output: { status },
    metadata: { resumePayload: { kind: 'await_human', resumeToken: 'gate-token' } },
    time: { start: 1, end: 2 },
  },
}) as unknown as NewPart;

const toolApproval = (approved: boolean) => ({
  type: 'tool', callID: 'call-tool', tool: 'tools__bash',
  state: {
    status: 'completed', input: { command: 'send-email' }, output: 'sent',
    metadata: {
      resumePayload: { kind: 'tool_approval', approvalId: 'approval-1', resumeToken: 'tool-token' },
      approvalResponse: { type: 'tool-approval-response', approvalId: 'approval-1', approved },
    },
    time: { start: 1, end: 2 },
  },
}) as unknown as NewPart;

const delegation = {
  type: 'tool', callID: 'call-helper', tool: 'subagent__sender',
  state: { status: 'completed', input: { task: 'send the email' }, output: 'Sent.', time: { start: 1, end: 3 } },
} as unknown as NewPart;

const ordinary = (index: number) => ({
  type: 'tool', callID: `call-${index}`, tool: 'tools__bash',
  state: { status: 'completed', input: { command: 'ls' }, output: 'ok', time: { start: 10 + index, end: 11 + index } },
}) as unknown as NewPart;

describe('whether an approved step already ran, across a run and its helpers', () => {
  let originalXdgDataHome: string | undefined;
  let dataHome: string;
  let projectRoot: string;

  beforeEach(async () => {
    originalXdgDataHome = process.env.XDG_DATA_HOME;
    dataHome = await mkdtemp(join(tmpdir(), 'agentuse-approved-step-'));
    projectRoot = join(dataHome, 'project');
    process.env.XDG_DATA_HOME = dataHome;
    await initStorage(projectRoot);
  });

  afterEach(async () => {
    if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = originalXdgDataHome;
    await rm(dataHome, { recursive: true, force: true });
  });

  async function addRun(name: string, parts: NewPart[], parent?: { id: string; manager: SessionManager }) {
    const manager = new SessionManager();
    if (parent) manager.setParentPath(parent.manager.getFullPath()!);
    const agentId = `agents/${name}`;
    const id = await manager.createSession({
      agent: { id: agentId, name, isSubAgent: Boolean(parent) },
      ...(parent && { parentSessionID: parent.id }),
      model: 'demo:test', version: 'test', config: {},
      project: { root: projectRoot, cwd: projectRoot },
    });
    const messageId = await manager.createMessage(id, agentId, {
      user: { prompt: { task: name } },
      assistant: {
        system: [], modelID: 'demo:test', providerID: 'demo', mode: 'build',
        path: { cwd: projectRoot, root: projectRoot }, cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    });
    for (const part of parts) await manager.addPart(id, agentId, messageId, part);
    await manager.setSessionCompleted(id, agentId);
    return { id, manager };
  }

  async function alreadyRan(sessionId: string): Promise<boolean> {
    const result = await getApprovalInfoUncached({ id: 'req', type: 'approval-info', projectRoot, sessionId, skipTokenCheck: true } as never);
    if (!('approval' in result) || !result.approval) throw new Error(JSON.stringify(result));
    return (result.approval as { approvedStepRan?: boolean }).approvedStepRan === true;
  }

  it('is seen in the run itself, however much happened after it', async () => {
    const run = await addRun('manager', [gate('approved'), ...Array.from({ length: 410 }, (_, index) => ordinary(index))]);
    expect(await alreadyRan(run.id)).toBe(true);
  });

  it('is seen when a helper did it', async () => {
    const run = await addRun('manager', [delegation]);
    await addRun('sender', [gate('approved')], run);
    expect(await alreadyRan(run.id)).toBe(true);
  });

  it('is seen when a helper of a helper ran an approved tool', async () => {
    const run = await addRun('manager', [delegation]);
    const middle = await addRun('middle', [delegation], run);
    await addRun('sender', [toolApproval(true)], middle);
    expect(await alreadyRan(run.id)).toBe(true);
  });

  it('is not reported for rejections, comments or ordinary steps', async () => {
    const run = await addRun('manager', [delegation, gate('comment'), ordinary(1)]);
    await addRun('sender', [gate('rejected'), toolApproval(false)], run);
    expect(await alreadyRan(run.id)).toBe(false);
  });
});
