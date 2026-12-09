import type { RunChatStatus } from '../../types';

const LABELS: Record<RunChatStatus['state'], string> = {
  working: 'Claude is working in the chat…',
  done: 'Claude finished',
  'needs-you': 'Claude needs you in the chat',
};

/** Where the Claude chat beside this run stands, as the Mac app reports it. */
export function RunChatStatusLine(props: { chat: RunChatStatus; onOpen?: (() => Promise<void>) | undefined }) {
  const { state, message, at } = props.chat;
  const time = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return (
    <div class={`run-chat-status is-${state}`} role="status">
      <span class="run-chat-status-dot" aria-hidden="true" />
      <span class="run-chat-status-text">
        <span class="run-chat-status-label">{state === 'done' ? `${LABELS.done} at ${time}` : LABELS[state]}</span>
        {state === 'done' && message && <span class="run-chat-status-message">{message}</span>}
      </span>
      {props.onOpen && (
        <button type="button" class="run-chat-status-open" onClick={() => void props.onOpen?.().catch(() => {})}>
          Open chat
        </button>
      )}
    </div>
  );
}
