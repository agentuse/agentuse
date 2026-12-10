import { useEffect, useState } from 'preact/hooks';
import type { CodingAgentActivity, RunChatStatus } from '../../types';
import { formatApprovalTime, formatRelativeTime } from '../lib/format';

/** The coding agent in a run's chat. Mac apps before Codex and Pi only ran Claude, and did not say. */
export const runChatClient = (chat: Pick<RunChatStatus, 'client'>): string => chat.client || 'Claude';

/** How the run page and home describe a chat's state, with its coding agent's name. */
export function runChatLabel(chat: Pick<RunChatStatus, 'state' | 'client'>, place = ''): string {
  const name = runChatClient(chat);
  if (chat.state === 'done') return `${name} finished`;
  return chat.state === 'working' ? `${name} is working${place}` : `${name} needs you${place}`;
}

/**
 * The coding agent the Mac app would open beside a run: its name, null when none is
 * installed, or undefined in a Mac app from before Codex and Pi, which only opens Claude.
 */
let lastAgentName: string | null = null;

export function useRunChatAgentName(): string | null | undefined {
  const ask = typeof window !== 'undefined' ? window.agentuseDesktop?.runChatAgentName : undefined;
  const [name, setName] = useState<string | null | undefined>(ask ? lastAgentName : undefined);
  useEffect(() => {
    if (!ask) return;
    let cancelled = false;
    void ask().then((found) => {
      lastAgentName = found;
      if (!cancelled) setName(found);
    }, () => {});
    return () => { cancelled = true; };
  }, [ask]);
  return name;
}

/** Where the coding agent chat beside this run stands, as the Mac app reports it. */
export function RunChatStatusLine(props: { chat: RunChatStatus; onOpen?: (() => Promise<void>) | undefined }) {
  const { state, message, at } = props.chat;
  const time = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const label = runChatLabel(props.chat, ' in the chat');
  return (
    <div class={`run-chat-status is-${state}`} role="status">
      <span class="run-chat-status-dot" aria-hidden="true" />
      <span class="run-chat-status-text">
        <span class="run-chat-status-label">{state === 'done' ? `${label} at ${time}` : `${label}${state === 'working' ? '…' : ''}`}</span>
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

/** Every coding agent on this run: the Mac app's chat first, then the agents seen through their tool calls. */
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
