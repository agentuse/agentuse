import { useEffect, useState } from 'preact/hooks';
import { useFetch } from '../hooks/use-fetch';
import { fetchCloudState, fetchCodingAgentClis, saveChatAgent, saveHandoffTerminal, type CodingAgentCliId, type CodingAgentCliOption, type TerminalAppOption } from '../lib/api';
import { CodingAgentList, useCodingAgents } from './coding-agent-list';
import { SettingsGroup as Group, SettingsRow as Row } from './settings-layout';

export function CopyField(props: { value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(props.value).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }, () => { /* the value stays visible to copy by hand */ });
  };
  return (
    <div class="no-agents-copy">
      <code>{props.value}</code>
      <button type="button" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}

type CodingAgentClis = Awaited<ReturnType<typeof fetchCodingAgentClis>>;

/** The coding agent programs on this computer. Another device gets nothing, since only this computer can start one. */
function useCodingAgentClis(): CodingAgentClis | undefined {
  const [payload, setPayload] = useState<CodingAgentClis>();
  useEffect(() => {
    let cancelled = false;
    void fetchCodingAgentClis()
      .then((found) => { if (!cancelled && found.canLaunch) setPayload(found); })
      .catch(() => { /* another device: nothing to choose here */ });
    return () => { cancelled = true; };
  }, []);
  return payload;
}

/** Which coding agent the Mac app's "Talk it over" opens beside a run. Only the Mac app opens one, so only it shows the row. */
export function ChatAgentRow(props: { clis: CodingAgentCliOption[]; chosen: CodingAgentCliId | undefined }) {
  const [agent, setAgent] = useState(props.chosen ?? '');
  const [error, setError] = useState<string | null>(null);
  if (props.clis.length === 0) {
    return <Row label="Talk runs over with" hint="Install Claude Code, Codex or Pi to talk a run over beside it."><span class="settings-hint">None installed</span></Row>;
  }
  const choose = (next: CodingAgentCliId) => {
    const previous = agent;
    setAgent(next);
    setError(null);
    saveChatAgent(next).catch((caught: Error) => {
      setAgent(previous);
      setError(caught.message || 'Could not save the coding agent.');
    });
  };
  return (
    <Row label="Talk runs over with" hint={error ?? 'Which coding agent opens beside a run when you press Talk it over.'}>
      <select class="settings-select" aria-label="Coding agent for run chats" value={agent} onChange={(event) => choose(event.currentTarget.value as CodingAgentCliId)}>
        {props.clis.map((cli) => <option key={cli.id} value={cli.id}>{cli.name}</option>)}
      </select>
    </Row>
  );
}

/** Which terminal app "Continue in Claude Code" or Codex opens in. Only this computer can start one, so only it shows the row. */
function HandoffTerminalRow(props: { terminals: TerminalAppOption[]; chosen: string | undefined }) {
  const { terminals } = props;
  const [terminal, setTerminal] = useState(props.chosen ?? '');
  const [error, setError] = useState<string | null>(null);
  if (terminals.length < 2) return null;

  const choose = (next: string) => {
    const previous = terminal;
    setTerminal(next);
    setError(null);
    saveHandoffTerminal(next).catch((caught: Error) => {
      setTerminal(previous);
      setError(caught.message || 'Could not save the terminal app.');
    });
  };

  return (
    <Row label="Open in" hint={error ?? 'Where Continue in Claude Code or Codex opens when the reviser can’t fix an agent itself.'}>
      <select class="settings-select" aria-label="Terminal app" value={terminal} onChange={(event) => choose(event.currentTarget.value)}>
        {terminals.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
      </select>
    </Row>
  );
}

/**
 * Settings › Connect apps: every way into AgentUse in one place. Coding agents
 * on this computer are set up with a button and always use the local address.
 * With AgentUse Cloud turned on, chat apps on the web reach this computer
 * through it. Other apps on this computer get the local address to paste.
 */
export function ConnectAppsSettingsGroup() {
  const agents = useCodingAgents();
  const cloud = useFetch('settings-cloud', () => fetchCloudState());
  const isDesktop = typeof window !== 'undefined' && Boolean(window.agentuseDesktop);
  const clis = useCodingAgentClis();
  const canChat = isDesktop && Boolean(window.agentuseDesktop?.runChatAgentName);
  const mcpUrl = cloud.data?.mcpUrl;
  const localUrl = `${location.origin}/mcp`;

  return (
    <div class="connect-apps">
      {!agents.error && (
        <Group title="Claude Code and Codex">
          <p class="settings-group-hint">Set up once, then say “Use AgentUse to…” in either one. Works in their apps and in the terminal. {agents.via === 'cloud' ? 'They use AgentUse Cloud, like your chat apps.' : 'They use this Mac directly.'}</p>
          <CodingAgentList agents={agents} />
          {clis && (
            <div class="handoff-terminal">
              {canChat && <ChatAgentRow clis={clis.clis} chosen={clis.chatAgent} />}
              <HandoffTerminalRow terminals={clis.terminals ?? []} chosen={clis.terminal} />
            </div>
          )}
        </Group>
      )}

      {cloud.data?.enabled && <Group title="Claude, ChatGPT and other chat apps">
        {mcpUrl
          ? <>
              <p class="settings-group-hint">
                They reach this machine through AgentUse Cloud{cloud.data?.account ? `, signed in as ${cloud.data.account}` : ''}. Add this address as a connector, sign in, then ask it to automate something.
              </p>
              <CopyField value={mcpUrl} />
            </>
          : <>
              <p class="settings-group-hint">They reach this machine through AgentUse Cloud, which isn't connected yet.</p>
              {isDesktop
                ? <div><button type="button" class="settings-item" onClick={() => void window.agentuseDesktop?.openSettings()}>Connect in Mac Settings…</button></div>
                : <p class="settings-group-hint">Run <code>agentuse setup</code> on this machine to connect it.</p>}
            </>}
      </Group>}

      {!agents.error && (
        <Group title="Another app on this Mac">
          <p class="settings-group-hint">Cursor, Windsurf or any app that supports MCP: add this address to it.</p>
          <CopyField value={localUrl} />
        </Group>
      )}
    </div>
  );
}
