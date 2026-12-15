import { useEffect, useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import type { ReasoningLevel } from '../../../../model-compatibility';
import { ApiRequestError, fetchProjectChangesets } from '../lib/api';
import { loadAuthoringModels, storeAuthoring, type AuthoringModelOption } from '../lib/authoring-prefs';
import { changesetEntries, rememberChangesetToken, startReviseChangeset } from '../lib/changeset-entry';
import { changesetReviewHref } from '../lib/changeset-view';
import { panelTitle, takeFixRequest, withPanelQuery } from '../lib/side-panel';
import { useTitle } from '../hooks/use-title';
import { Loading } from '../components/loading';

/**
 * The first screen of the reviser in the side panel. It asks what to change,
 * or, when the Fix button opened it, starts straight away from the failed run. Once the
 * reviser is running the panel turns into that change set's review page. An
 * agent that already has changes open goes straight to them.
 */

export function fixInstruction(reason?: string): string {
  const why = reason?.trim() ? ` It stopped with: ${reason.trim()}` : '';
  return `This agent is failing.${why} Find out why and fix it. If the cause is outside this agent and its scripts, or needs a login, key or other setup, say so instead of changing files.`;
}

// What was typed survives closing the panel, until the reviser starts with it.
const draftKey = (projectId: string, agentPath: string) => `agentuse:revise-draft:${projectId}:${agentPath}`;

function readDraft(projectId: string, agentPath: string): string {
  try {
    return sessionStorage.getItem(draftKey(projectId, agentPath)) ?? '';
  } catch {
    return '';
  }
}

function keepDraft(projectId: string, agentPath: string, text: string): void {
  try {
    if (text.trim()) sessionStorage.setItem(draftKey(projectId, agentPath), text);
    else sessionStorage.removeItem(draftKey(projectId, agentPath));
  } catch { /* keeping the draft is a convenience only */ }
}

export default function ReviseStart() {
  const location = useLocation();
  const projectId = location.query.project ?? '';
  const agentPath = location.query.agent ?? '';
  const agentName = location.query.name || agentPath.split('/').pop()?.replace(/\.agentuse$/, '') || 'this agent';
  const originSessionId = location.query.origin || undefined;
  const isFix = location.query.fix === '1';
  const [autoFix] = useState(() => isFix && takeFixRequest(projectId, agentPath));

  const [models, setModels] = useState<AuthoringModelOption[] | null>(null);
  const [model, setModel] = useState('');
  const [reasoning, setReasoning] = useState<ReasoningLevel>('medium');
  const [instruction, setInstruction] = useState(() => readDraft(projectId, agentPath) || (isFix ? fixInstruction(location.query.reason) : ''));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsProvider, setNeedsProvider] = useState(false);
  const instructionRef = useRef<HTMLTextAreaElement>(null);
  const started = useRef(false);

  useTitle(panelTitle(isFix ? 'Fix' : 'Revise', agentName));

  const openChangeset = (sessionId: string, token?: string) => {
    location.route(withPanelQuery(changesetReviewHref(projectId, sessionId, token)), true);
  };

  const start = async (text: string, chosenModel: string, chosenReasoning: ReasoningLevel) => {
    if (started.current) return;
    started.current = true;
    setBusy(true);
    setError(null);
    try {
      const payload = await startReviseChangeset({
        projectId,
        target: agentPath,
        instruction: text,
        model: chosenModel,
        reasoning: chosenReasoning,
        originSessionId,
      });
      keepDraft(projectId, agentPath, '');
      rememberChangesetToken(payload.changeset.sessionId, payload.sessionToken);
      openChangeset(payload.changeset.sessionId, payload.sessionToken);
    } catch (caught) {
      started.current = false;
      setBusy(false);
      const href = caught instanceof ApiRequestError && typeof caught.details.href === 'string' ? caught.details.href : null;
      if (href) {
        location.route(withPanelQuery(href), true);
        return;
      }
      setError((caught as Error).message || 'Could not start the reviser.');
    }
  };

  useEffect(() => {
    if (!projectId || !agentPath) {
      setError('This link is missing its project or agent.');
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const [existing, options] = await Promise.all([
          fetchProjectChangesets(projectId, agentPath).then((payload) => changesetEntries(payload.changesets).find((entry) => entry.active)),
          loadAuthoringModels(),
        ]);
        if (cancelled) return;
        if (existing) {
          location.route(withPanelQuery(existing.href), true);
          return;
        }
        setModels(options.models);
        setModel(options.model);
        setReasoning(options.reasoning);
        if (!options.model) {
          setNeedsProvider(true);
          return;
        }
        if (autoFix) void start(fixInstruction(location.query.reason), options.model, options.reasoning);
        else requestAnimationFrame(() => instructionRef.current?.focus());
      } catch (caught) {
        if (!cancelled) setError((caught as Error).message || 'Could not load the reviser.');
      }
    })();
    return () => { cancelled = true; };
  }, [projectId, agentPath]);

  const submit = () => {
    if (!instruction.trim() || !model || busy) return;
    void start(instruction.trim(), model, reasoning);
  };

  if (needsProvider) {
    return (
      <div class="page-revise-start">
        <main>
          <p class="empty">The reviser needs a model to work with. <a href="/settings">Add a model provider in Settings</a>, then try again.</p>
        </main>
      </div>
    );
  }
  if (error && !models) {
    return <div class="page-revise-start"><main><p class="empty" role="alert">{error}</p></main></div>;
  }
  if (!models || (autoFix && !error)) {
    return <Loading label={autoFix ? `Starting a fix for ${agentName}` : 'Loading the reviser'} />;
  }

  return (
    <div class="page-revise-start">
      <main>
        <header class="revise-start-head">
          <span class="changeset-mode">Revise</span>
          <strong title={agentPath}>{agentName}</strong>
        </header>
        <div class="agent-revision-form-body">
          <div class="agent-revision-intro"><span>{originSessionId
            ? 'The reviser reads this run, finds the cause and proposes a change. Nothing changes until you apply it.'
            : 'The reviser reads this agent and proposes a change. Nothing changes until you apply it.'}</span></div>
          {originSessionId && <p class="agent-revision-gate-note">This changes the agent for future runs, not the run you came from.</p>}
          <label class="agent-revision-field"><span>What should change?</span><textarea ref={instructionRef} value={instruction} disabled={busy} placeholder="e.g. exclude refunded orders, or make results shorter without missing urgent tickets" onInput={(event) => { const text = (event.target as HTMLTextAreaElement).value; setInstruction(text); keepDraft(projectId, agentPath, text); }} onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); submit(); } }} /></label>
          <div class="agent-revision-models">
            <label class="agent-revision-field"><span>Authoring model</span><select value={model} disabled={busy} onChange={(event) => { const value = (event.target as HTMLSelectElement).value; setModel(value); storeAuthoring({ model: value }); }}>{models.map((option) => <option value={option.value}>{option.label}</option>)}</select></label>
            <label class="agent-revision-field"><span>Thinking effort</span><select value={reasoning} disabled={busy} onChange={(event) => { const value = (event.target as HTMLSelectElement).value as ReasoningLevel; setReasoning(value); storeAuthoring({ reasoning: value }); }}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
          </div>
          {error && <p class="agent-revision-error" role="alert">{error}</p>}
          <div class="agent-revision-actions"><span class="hint"><span class="kbd">⌘⏎</span> start</span><button type="button" class="agent-revision-primary" disabled={busy || !instruction.trim() || !model} onClick={submit}>{busy ? 'Starting…' : 'Start revision'}</button></div>
        </div>
      </main>
    </div>
  );
}
