import { describe, expect, it } from 'bun:test';
import { renderToString } from 'preact-render-to-string';
import { BrokenAgentRow, QuietAgentRow, type BrokenAgent } from '../src/cli/serve/web/components/attention-groups';
import type { DeliveryPaceAgent } from '../src/cli/serve/web/lib/api';
import { isFixHref, revisePanelHref } from '../src/cli/serve/web/lib/side-panel';

describe("Home's links to an agent's runs", () => {
  it('carry the project, so agents with the same name in two projects stay apart', () => {
    const broken = { key: 'work::agents/digest.agentuse', project: 'work', name: 'digest', rows: [], autoPause: { at: 1, reason: 'failed five times' } } as unknown as BrokenAgent;
    const quiet = { project: 'work', path: 'agents/digest.agentuse', name: 'digest', pace: { strip: [], quiet: true } } as unknown as DeliveryPaceAgent;
    for (const html of [renderToString(<BrokenAgentRow agent={broken} />), renderToString(<QuietAgentRow agent={quiet} now={2} />)]) {
      expect(html).toMatch(/\/sessions\?agent=digest&(amp;)?project=work/);
    }
  });
});

describe('opening the reviser drawer again', () => {
  it('starts fresh only for a fix', () => {
    const request = { projectId: 'work', agentPath: 'agents/digest.agentuse' };
    expect(isFixHref(revisePanelHref({ ...request, fix: true }))).toBe(true);
    expect(isFixHref(revisePanelHref(request))).toBe(false);
  });
});
