import { useEffect, useRef, useState } from 'preact/hooks';
import type { CodingAgentActivity, RunChatStatus } from '../../types';
import { fetchCodingAgentClis, saveChatAgent, type CodingAgentCliId, type CodingAgentCliOption } from '../lib/api';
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

/** The run chat's short name for a coding agent program, as the Mac app's tab shows it. */
const chatNameOf = (cli: CodingAgentCliOption): string => cli.id === 'claude-code' ? 'Claude' : cli.name;

/**
 * "Talk it over with Codex", with an arrow beside it that lists the other coding agents
 * installed. Picking one saves it for every run (the same setting as in Settings) and
 * renames the button; pressing the button opens it.
 */
export function RunChatButton(props: {
  label: string;
  title: string;
  /** The arrow shows only before a chat exists, in a Mac app that can open another agent. */
  canSwitch: boolean;
  onOpen: () => void;
  onPicked: (name: string) => void;
  onError: (message: string) => void;
}) {
  const [menu, setMenu] = useState<{ clis: CodingAgentCliOption[]; chosen?: CodingAgentCliId | undefined } | null>(null);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!props.canSwitch) return;
    let cancelled = false;
    void fetchCodingAgentClis().then((payload) => {
      if (!cancelled && payload.canLaunch) setMenu({ clis: payload.clis, chosen: payload.chatAgent });
    }, () => { /* no list: the button still opens the agent the app picks */ });
    return () => { cancelled = true; };
  }, [props.canSwitch]);
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === 'Escape' : !root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  const pick = (cli: CodingAgentCliOption) => {
    setOpen(false);
    if (!menu || cli.id === menu.chosen) return;
    const previous = menu.chosen;
    setMenu({ ...menu, chosen: cli.id });
    props.onPicked(chatNameOf(cli));
    saveChatAgent(cli.id).catch((caught: Error) => {
      setMenu((current) => current && { ...current, chosen: previous });
      props.onError(caught.message || 'Could not switch the coding agent.');
    });
  };
  const switchable = props.canSwitch && menu && menu.clis.length > 1;
  return (
    <div class={`run-chat-button${switchable ? ' is-split' : ''}`} ref={root}>
      <button type="button" class="run-chat-button-main" onClick={props.onOpen} title={props.title}>{props.label}</button>
      {switchable && (
        <button
          type="button"
          class="run-chat-button-arrow"
          aria-label="Choose the coding agent"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen(!open)}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg>
        </button>
      )}
      {switchable && open && (
        <div class="run-chat-button-menu" role="menu" aria-label="Talk runs over with">
          {menu.clis.map((cli) => (
            <button key={cli.id} type="button" role="menuitemradio" aria-checked={cli.id === menu.chosen} class="run-chat-button-option" onClick={() => pick(cli)}>
              <span class="run-chat-button-check" aria-hidden="true">{cli.id === menu.chosen ? '✓' : ''}</span>
              {cli.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
