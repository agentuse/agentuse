import { useState } from 'preact/hooks';
import { noAutofill } from '../lib/form';

type Stage = 'ask' | 'preview' | 'saving' | 'saved';

/**
 * After the reviewer's change lands, or after a change asked for once the
 * work already went out: should the agent do this every time? Nothing is
 * saved until the reviewer has seen, and may edit, the exact rule the agent
 * gets. Approving the work never saves anything.
 */
export function EveryTimePrompt(props: {
  change: string;
  agentName: string;
  /** The work already went out, so the change can only apply to the next run. */
  forNextRun?: boolean;
  /** Whether saved rules reach future runs (learning.apply). */
  applies: boolean;
  onSave: (rule: string) => Promise<void>;
  onDismiss: () => void;
}) {
  const [stage, setStage] = useState<Stage>(props.forNextRun ? 'preview' : 'ask');
  const [rule, setRule] = useState(props.change);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    const text = rule.trim();
    if (!text) return;
    setStage('saving');
    setError(null);
    try {
      await props.onSave(text);
      setStage('saved');
    } catch (err) {
      setError((err as Error).message || String(err));
      setStage('preview');
    }
  };

  if (stage === 'saved') {
    return (
      <div class="every-time is-saved" role="status">
        <strong>Saved to {props.agentName}.</strong>
        <span>{props.applies ? ' Future runs follow it.' : ' It applies once learning is turned on for this agent.'}</span>
      </div>
    );
  }

  if (stage === 'ask') {
    return (
      <div class="every-time">
        <div class="every-time-text">
          <strong>Keep this change every time?</strong>
          <span class="every-time-quote">{props.change}</span>
          <span class="every-time-hint">You will see the change to the agent before it saves.</span>
        </div>
        <div class="every-time-actions">
          <button type="button" onClick={props.onDismiss}>Just this one</button>
          <button type="button" onClick={() => setStage('preview')}>Every time</button>
        </div>
      </div>
    );
  }

  return (
    <div class="every-time is-preview">
      <div class="every-time-text">
        <strong>{props.forNextRun ? 'This already went out, so it will not be sent again.' : `Add this to ${props.agentName}?`}</strong>
        <span class="every-time-hint">
          {props.forNextRun
            ? `Save the change to ${props.agentName} so the next run follows it. This is the rule it gets:`
            : 'This is the rule future runs get. Edit it if the wording is off.'}
        </span>
      </div>
      <textarea
        class="every-time-rule"
        aria-label="Rule to save"
        value={rule}
        rows={2}
        disabled={stage === 'saving'}
        {...noAutofill}
        onInput={(event) => setRule(event.currentTarget.value)}
      />
      {error && <p class="every-time-error" role="alert">{error}</p>}
      <div class="every-time-actions">
        <button type="button" disabled={stage === 'saving'} onClick={props.onDismiss}>{props.forNextRun ? 'Cancel' : 'Just this one'}</button>
        <button type="button" class="primary" disabled={stage === 'saving' || !rule.trim()} onClick={() => void save()}>
          {stage === 'saving' ? 'Saving…' : 'Save to agent'}
        </button>
      </div>
    </div>
  );
}
