import { describe, expect, it } from 'bun:test';
import { isPanelHref, revisePanelHref, withPanelQuery } from '../src/cli/serve/web/lib/side-panel';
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
