import { afterEach, describe, expect, it } from 'bun:test';
import { isPanelHref, openRevisePanel, revisePanelHref, takeFixRequest, withPanelQuery } from '../src/cli/serve/web/lib/side-panel';
import { fixInstruction } from '../src/cli/serve/web/routes/revise-start';

describe('side panel addresses', () => {
  it('marks a dashboard page for the panel, keeping its own query', () => {
    expect(withPanelQuery('/projects/p/changesets/01ABC?token=t')).toBe('/projects/p/changesets/01ABC?token=t&panel=1');
    expect(isPanelHref('/projects/p/changesets/01ABC?token=t&panel=1')).toBe(true);
    expect(isPanelHref('/sessions/01ABC?project=p')).toBe(false);
  });

  it('opens the reviser on an agent, from a failed run, ready to fix', () => {
    const href = revisePanelHref({ projectId: 'demo', agentPath: 'agents/mail.agentuse', agentName: 'mail', originSessionId: '01RUN', fix: true });
    const url = new URL(href, 'https://agentuse.local');
    expect(url.pathname).toBe('/revise');
    expect(Object.fromEntries(url.searchParams)).toEqual({ project: 'demo', agent: 'agents/mail.agentuse', name: 'mail', origin: '01RUN', fix: '1', panel: '1' });
  });

  it('says why when there is no run to read', () => {
    expect(fixInstruction('Paused after the same failure twice')).toContain('It stopped with: Paused after the same failure twice');
    expect(fixInstruction()).toStartWith('This agent is failing. Find out why');
  });
});

describe('starting a fix', () => {
  const realStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const realWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  afterEach(() => {
    for (const [name, real] of [['localStorage', realStorage], ['window', realWindow]] as const) {
      if (real) Object.defineProperty(globalThis, name, real);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  function browser(): void {
    const kept = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => { kept.set(key, value); },
      removeItem: (key: string) => { kept.delete(key); },
    } });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { location: { href: 'http://127.0.0.1:12233/' } }) });
  }

  it('starts by itself once after the Fix button, and only for that agent', () => {
    browser();
    openRevisePanel({ projectId: 'demo', agentPath: 'mail.agentuse', fix: true });
    expect(takeFixRequest('demo', 'other.agentuse')).toBe(false);
    expect(takeFixRequest('demo', 'mail.agentuse')).toBe(true);
    expect(takeFixRequest('demo', 'mail.agentuse')).toBe(false);
  });

  it('never starts from an address alone, or long after the press', () => {
    browser();
    expect(takeFixRequest('demo', 'mail.agentuse')).toBe(false);
    openRevisePanel({ projectId: 'demo', agentPath: 'mail.agentuse', fix: true });
    expect(takeFixRequest('demo', 'mail.agentuse', Date.now() + 120_000)).toBe(false);
  });
});
