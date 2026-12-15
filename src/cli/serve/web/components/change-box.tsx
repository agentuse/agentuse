import type { Ref } from 'preact';
import { useState } from 'preact/hooks';
import { noAutofill } from '../lib/form';
import type { CodingAgentActivity, RunChatStatus } from '../../types';
import { RunChatButton, RunCodingAgents, runChatClient, useRunChatAgentName } from './run-chat-status';

function fitHeight(field: HTMLTextAreaElement): void {
  field.style.height = '';
  if (field.value) field.style.height = `${field.scrollHeight}px`;
}

/** The one box on a run's card: "What should change?". Enter sends, Shift+Enter
 *  adds a line. What a message does depends on the card, so the parent decides. */
export function ChangeBox(props: {
  id: string;
  placeholder?: string;
  disabled?: boolean;
  busy?: boolean;
  inputRef?: Ref<HTMLTextAreaElement>;
  /** A send that can fail resolves false, and the words go back in the box. */
  onSend: (text: string) => void | Promise<boolean>;
  /** Offered beside the box, for talking the change over before sending it.
   *  A failure shows under the button, where the person is looking. */
  onOpenChat?: (() => Promise<void>) | undefined;
  /** Where the coding agent chat beside the run stands, shown above the box. */
  chat?: RunChatStatus | undefined;
  /** Other coding agents seen on the run through their tool calls. */
  codingAgents?: CodingAgentActivity[] | undefined;
}) {
  const [chatError, setChatError] = useState('');
  const [pickedName, setPickedName] = useState<string | null>(null);
  const installedName = useRunChatAgentName();
  const agentName = pickedName ?? installedName;
  const send = (field: HTMLTextAreaElement | null) => {
    if (!field || props.disabled || props.busy) return;
    const text = field.value.trim();
    if (!text) {
      field.focus();
      return;
    }
    const sent = props.onSend(text);
    field.value = '';
    fitHeight(field);
    void sent?.then((landed) => {
      if (landed || field.value) return;
      field.value = text;
      fitHeight(field);
    });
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
          fitHeight(event.currentTarget);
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
  if (!props.onOpenChat) return <>{status}{box}</>;
  const chatName = props.chat ? runChatClient(props.chat) : agentName === undefined ? 'Claude' : agentName;
  return (
    <>
      {status}
      {box}
      <RunChatButton
        label={props.chat ? `Open the ${chatName} chat` : `Talk it over with ${chatName ?? 'a coding agent'}`}
        title={`Open ${chatName ?? 'a coding agent'} beside this run. It reads the run and can ask it to redo; only you approve.`}
        canSwitch={!props.chat && agentName !== undefined}
        onOpen={() => {
          setChatError('');
          props.onOpenChat?.().catch((err: unknown) => setChatError((err as Error).message || String(err)));
        }}
        onPicked={setPickedName}
        onError={setChatError}
      />
      {chatError && <p class="change-box-error" role="alert">{chatError}</p>}
    </>
  );
}
