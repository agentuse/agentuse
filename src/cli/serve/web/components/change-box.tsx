import type { Ref } from 'preact';
import { useState } from 'preact/hooks';
import { noAutofill } from '../lib/form';
import type { CodingAgentActivity, RunChatStatus } from '../../types';
import { RunCodingAgents } from './run-chat-status';

/** The one box on a run's card: "What should change?". Enter sends, Shift+Enter
 *  adds a line. What a message does depends on the card, so the parent decides. */
export function ChangeBox(props: {
  id: string;
  placeholder?: string;
  disabled?: boolean;
  busy?: boolean;
  inputRef?: Ref<HTMLTextAreaElement>;
  onSend: (text: string) => void;
  /** Offered beside the box, for talking the change over before sending it.
   *  A failure shows under the button, where the person is looking. */
  onOpenClaude?: (() => Promise<void>) | undefined;
  /** Where the Claude chat beside the run stands, shown above the box. */
  chat?: RunChatStatus | undefined;
  /** Other coding agents seen on the run through their tool calls. */
  codingAgents?: CodingAgentActivity[] | undefined;
}) {
  const [claudeError, setClaudeError] = useState('');
  const send = (field: HTMLTextAreaElement | null) => {
    if (!field || props.disabled || props.busy) return;
    const text = field.value.trim();
    if (!text) {
      field.focus();
      return;
    }
    props.onSend(text);
    field.value = '';
    field.style.height = '';
  };
  const box = (
    <form
      class="change-box"
      onSubmit={(event) => {
        event.preventDefault();
        send((event.currentTarget as HTMLFormElement).querySelector('textarea'));
      }}
    >
      <textarea
        id={props.id}
        {...(props.inputRef && { ref: props.inputRef })}
        rows={1}
        aria-label={props.placeholder ?? 'What should change?'}
        placeholder={props.placeholder ?? 'What should change?'}
        disabled={props.disabled}
        {...noAutofill}
        onInput={(event) => {
          const field = event.currentTarget;
          field.style.height = '';
          field.style.height = `${field.scrollHeight}px`;
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
          event.preventDefault();
          send(event.currentTarget);
        }}
      />
      <button type="submit" class="change-box-send" disabled={props.disabled || props.busy} aria-label="Send" title="Send (Enter)">
        {props.busy
          ? <span class="btn-spinner" aria-hidden="true" />
          : <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg>}
      </button>
    </form>
  );
  const status = <RunCodingAgents chat={props.chat} agents={props.codingAgents} />;
  if (!props.onOpenClaude) return <>{status}{box}</>;
  return (
    <>
      {status}
      {box}
      <button
        type="button"
        class="change-box-claude"
        onClick={() => {
          setClaudeError('');
          props.onOpenClaude?.().catch((err: unknown) => setClaudeError((err as Error).message || String(err)));
        }}
        title="Open Claude Code beside this run. It reads the run and can ask it to redo; only you approve.">
        {props.chat ? 'Open the Claude chat' : 'Talk it over with Claude'}
      </button>
      {claudeError && <p class="change-box-error" role="alert">{claudeError}</p>}
    </>
  );
}
