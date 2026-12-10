import type { CodingAgentActivity, RunChatStatus } from '../../types';
import { formatApprovalTime, formatRelativeTime } from '../lib/format';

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

/** A coding agent seen on this run through its tool calls. It can't say when it is done, so this says what it last did and when. */
export function CodingAgentActivityLine(props: { activity: CodingAgentActivity }) {
  const { client, action, at } = props.activity;
  return (
    <div class="run-chat-status is-activity" role="status">
      <span class="run-chat-status-dot" aria-hidden="true" />
      <span class="run-chat-status-text">
        <span class="run-chat-status-label">{client} worked on this run <span title={formatApprovalTime(at)}>{formatRelativeTime(at)}</span></span>
        <span class="run-chat-status-message">Last did: {action}</span>
      </span>
    </div>
  );
}

/** Every coding agent on this run: the Mac app's Claude chat first, then the agents seen through their tool calls. */
export function RunCodingAgents(props: { chat?: RunChatStatus | undefined; agents?: CodingAgentActivity[] | undefined; onOpen?: (() => Promise<void>) | undefined }) {
  const agents = props.agents ?? [];
  if (!props.chat && agents.length === 0) return null;
  return (
    <>
      {props.chat && <RunChatStatusLine chat={props.chat} onOpen={props.onOpen} />}
      {agents.map((activity) => <CodingAgentActivityLine key={activity.client} activity={activity} />)}
    </>
  );
}
