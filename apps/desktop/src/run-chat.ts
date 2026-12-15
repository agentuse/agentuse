import { existsSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { CODING_AGENT_CLI_IDS, type CodingAgentCliId } from "../../../src/onboarding/coding-agent-cli";

/** What the app needs from a run to start a coding agent beside it. */
export interface RunChatInfo {
  sessionId: string;
  /** The project id AgentUse files the run under. */
  project?: string;
  agentName: string;
  agentFile?: string;
  projectPath: string;
  status: string;
}

/** The run's facts from the dashboard's session JSON, or undefined when it is not a run on this Mac. */
export function parseRunChatInfo(payload: unknown): RunChatInfo | undefined {
  const session = (payload as { session?: Record<string, unknown> } | null)?.session;
  if (!session || typeof session.sessionId !== "string" || typeof session.projectPath !== "string") return undefined;
  if (!existsSync(session.projectPath)) return undefined;
  const agent = (session.agent ?? {}) as { name?: unknown; id?: unknown; filePath?: unknown };
  const agentName = typeof agent.name === "string" && agent.name ? agent.name : typeof agent.id === "string" ? agent.id : "this agent";
  return {
    sessionId: session.sessionId,
    ...(typeof session.project === "string" && session.project && { project: session.project }),
    agentName,
    ...(typeof agent.filePath === "string" && agent.filePath && { agentFile: agent.filePath }),
    projectPath: session.projectPath,
    status: typeof session.status === "string" ? session.status : "unknown",
  };
}

/** Added to the coding agent's own instructions, so it opens already knowing the run but waits for the person. */
export function runChatInstructions(info: RunChatInfo): string {
  return [
    `You are open beside AgentUse run ${info.sessionId} of the work agent "${info.agentName}", in the AgentUse Mac app.`,
    info.agentFile ? `The agent's file is ${info.agentFile}.` : "",
    `The run's status when this chat opened: ${info.status}.`,
    `For this run, use the ${RUN_CHAT_MCP_NAME} MCP tools. They talk to the AgentUse on this Mac directly, so they need no choose_context: call get_session with session_id "${info.sessionId}"${info.project ? ` and project "${info.project}"` : ""} to read the run, its draft and its log before answering about it.`,
    "To have the run change its work, use message_run; the person approves on the run's card. You never approve, reject or pick an option for them.",
    "To change the agent itself, edit its file and the files it uses, like any change in this project.",
    "Wait for the person to say what they want.",
  ].filter(Boolean).join("\n");
}

/** Claude stores a chat under a folder named after its working directory. */
export function claudeTranscriptPath(cwd: string, chatId: string, home = homedir()): string {
  return join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${chatId}.jsonl`);
}

/** The MCP server the run chat adds, so Claude reaches this Mac's AgentUse without going through Cloud. */
export const RUN_CHAT_MCP_NAME = "agentuse-run";

/** Claude's --mcp-config file for the run chat: the dashboard's own /mcp, with its key when it has one. */
export function runChatMcpConfig(dashboardUrl: string, apiKey?: string): string {
  return JSON.stringify({
    mcpServers: {
      [RUN_CHAT_MCP_NAME]: {
        type: "http",
        url: new URL("/mcp", dashboardUrl).toString(),
        // The run-chat header tells the daemon not to list this chat's tool calls
        // as coding-agent activity: its hooks already report where it stands.
        headers: { "X-AgentUse-Run-Chat": "1", ...(apiKey && { Authorization: `Bearer ${apiKey}` }) },
      },
    },
  }, null, 2);
}

/** Where the run chat stands: the coding agent working, done and waiting for the next message, or stopped on a question only the person can answer. */
export type RunChatState = "working" | "done" | "needs-you";

export interface RunChatReport {
  state: RunChatState;
  /** The start of the coding agent's last reply, once it is done. */
  message?: string;
  /** Codex's id for the chat, which it only says when a turn ends. Resuming needs it. */
  chatId?: string;
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** The coding agents a run chat can open: the program each runs, and the short name the app shows. */
export const RUN_CHAT_AGENTS: Record<CodingAgentCliId, { bin: string; name: string }> = {
  "claude-code": { bin: "claude", name: "Claude" },
  codex: { bin: "codex", name: "Codex" },
  pi: { bin: "pi", name: "Pi" },
};

export interface RunChatAgent {
  id: CodingAgentCliId;
  name: string;
  path: string;
}

export const NO_RUN_CHAT_AGENT = "No coding agent found. Install Claude Code, Codex or Pi, then try again.";

/** The saved coding agent while it is installed, else the first one installed (Claude Code, Codex, then Pi). */
export function findRunChatAgent(pathValue: string, saved: string | undefined, exists: (path: string) => boolean = existsSync): RunChatAgent | undefined {
  const installed = CODING_AGENT_CLI_IDS.flatMap((id) => {
    const path = findProgram(pathValue, RUN_CHAT_AGENTS[id].bin, exists);
    return path ? [{ id, name: RUN_CHAT_AGENTS[id].name, path }] : [];
  });
  return installed.find((agent) => agent.id === saved) ?? installed[0];
}

/** Codex and Pi read the dashboard's key from here, so it never shows in a process list. */
export const RUN_CHAT_KEY_ENV = "AGENTUSE_RUN_KEY";

/** Moves a file into place in one step, so the app never reads half of it. */
const replaceFile = (file: string, writer: string) => `${writer} > ${shellQuote(file)}.$$ && mv -f ${shellQuote(file)}.$$ ${shellQuote(file)}`;

const toml = (value: string) => JSON.stringify(value);

/**
 * Codex's arguments for the run chat, all as -c overrides that last only this session:
 * the run's MCP server, the instructions, and a notify command that leaves Codex's
 * end-of-turn report (with its chat id) in the status file. Codex says nothing when a
 * turn starts, so its chat only ever reports done.
 */
export function codexLaunchArgs(input: { threadId?: string | undefined; dashboardUrl: string; withKey: boolean; instructions: string; statusFile: string }): string[] {
  const server = `mcp_servers.${RUN_CHAT_MCP_NAME}`;
  const notify = ["/bin/sh", "-c", replaceFile(input.statusFile, `printf '%s' "$1"`), "sh"];
  const config = [
    `${server}.url=${toml(new URL("/mcp", input.dashboardUrl).toString())}`,
    `${server}.http_headers={"X-AgentUse-Run-Chat"="1"}`,
    ...(input.withKey ? [`${server}.bearer_token_env_var=${toml(RUN_CHAT_KEY_ENV)}`] : []),
    `developer_instructions=${toml(input.instructions)}`,
    `notify=[${notify.map(toml).join(",")}]`,
  ];
  return [...(input.threadId ? ["resume", input.threadId] : []), ...config.flatMap((entry) => ["-c", entry])];
}

/** Pi's arguments: the same session id every time (Pi makes it or picks it up), the instructions, and the extension below. */
export function piLaunchArgs(chatId: string, instructions: string, extensionFile: string): string[] {
  return ["--session-id", chatId, "--append-system-prompt", instructions, "-e", extensionFile];
}

/**
 * A Pi extension for the run chat: it adds the run's MCP server for this session only
 * and writes Claude-style hook events to the status file, so the app reads every agent
 * the same way.
 */
export function piRunChatExtension(dashboardUrl: string, statusFile: string): string {
  return `import { renameSync, writeFileSync } from "node:fs";

const STATUS_FILE = ${JSON.stringify(statusFile)};
const KEY = process.env[${JSON.stringify(RUN_CHAT_KEY_ENV)}];

function report(event) {
  const temporary = \`\${STATUS_FILE}.\${process.pid}\`;
  writeFileSync(temporary, JSON.stringify(event));
  renameSync(temporary, STATUS_FILE);
}

function lastReply(messages) {
  const reply = [...(messages ?? [])].reverse().find((message) => message?.role === "assistant");
  if (!reply) return undefined;
  if (typeof reply.content === "string") return reply.content;
  return (reply.content ?? []).filter((part) => part?.type === "text").map((part) => part.text).join("\\n");
}

export default function (pi) {
  pi.registerMcpServer(${JSON.stringify(RUN_CHAT_MCP_NAME)}, {
    url: ${JSON.stringify(new URL("/mcp", dashboardUrl).toString())},
    headers: { "X-AgentUse-Run-Chat": "1", ...(KEY ? { Authorization: \`Bearer \${KEY}\` } : {}) },
  });
  let reply;
  pi.on("agent_start", () => {
    reply = undefined;
    report({ hook_event_name: "UserPromptSubmit" });
  });
  pi.on("agent_end", (event) => { reply = lastReply(event.messages) ?? reply; });
  pi.on("agent_settled", () => report({ hook_event_name: "Stop", last_assistant_message: reply }));
}
`;
}

/** Claude's --settings for the run chat: hooks that leave where the chat stands in one file the app watches. */
export function runChatHookSettings(statusFile: string): string {
  const replace = (writer: string) => replaceFile(statusFile, writer);
  const hook = (command: string) => [{ hooks: [{ type: "command", command }] }];
  const working = (event: string) => hook(replace(`printf '{"hook_event_name":"${event}"}'`));
  return JSON.stringify({
    hooks: {
      UserPromptSubmit: working("UserPromptSubmit"),
      PostToolUse: working("PostToolUse"),
      Stop: hook(replace("cat")),
      Notification: hook(replace("cat")),
    },
  });
}

const REPLY_PREVIEW_CHARS = 140;

function replyPreview(reply: unknown): string | undefined {
  if (typeof reply !== "string") return undefined;
  const line = reply.split("\n").map((text) => text.replace(/^[#>*\-\s]+/, "").replace(/\*\*/g, "").trim()).find(Boolean);
  if (!line) return undefined;
  return line.length > REPLY_PREVIEW_CHARS ? `${line.slice(0, REPLY_PREVIEW_CHARS - 1).trimEnd()}…` : line;
}

/** What the status file says about the chat, or undefined for an event that changes nothing (like Claude idling).
 *  Claude's hooks and the Pi extension write Claude's hook events; Codex's notify writes its own turn report. */
export function parseRunChatHook(text: string): RunChatReport | undefined {
  let event: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object") return undefined;
    event = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (event.type === "agent-turn-complete") {
    const message = replyPreview(event["last-assistant-message"]);
    const chatId = event["thread-id"];
    return { state: "done", ...(message && { message }), ...(typeof chatId === "string" && chatId && { chatId }) };
  }
  switch (event.hook_event_name) {
    case "UserPromptSubmit":
    case "PostToolUse":
      return { state: "working" };
    case "Stop": {
      const message = replyPreview(event.last_assistant_message);
      return { state: "done", ...(message && { message }) };
    }
    case "Notification": {
      const type = event.notification_type;
      const asks = type === "permission_prompt" || type === "elicitation_dialog"
        || (type === undefined && typeof event.message === "string" && /permission/i.test(event.message));
      return asks ? { state: "needs-you" } : undefined;
    }
    default:
      return undefined;
  }
}

/** Resumes the run's chat when Claude saved one, otherwise starts it under the id the app keeps. */
export function claudeLaunchArgs(chatId: string, instructions: string, resume: boolean, mcpConfigFile: string, settingsFile: string): string[] {
  return [resume ? "--resume" : "--session-id", chatId, "--mcp-config", mcpConfigFile, "--settings", settingsFile, "--append-system-prompt", instructions];
}

/** The same chat in the person's own terminal app, with the same tools and instructions.
 *  It can hold the dashboard's key, so the script deletes itself as it starts. */
export function terminalLaunchScript(cwd: string, programPath: string, args: string[], env: Record<string, string> = {}): string {
  return [
    "#!/bin/sh",
    'rm -f "$0"',
    `cd ${shellQuote(cwd)} || exit 1`,
    ...Object.entries(env).map(([name, value]) => `export ${name}=${shellQuote(value)}`),
    `exec ${[programPath, ...args].map(shellQuote).join(" ")}`,
    "",
  ].join("\n");
}

/** Which chat belongs to which run, kept across restarts so a closed tab can come back. */
export class RunChatStore {
  private chats: Record<string, string> | undefined;

  constructor(private readonly file: string) {}

  /** The chat kept under this key, or a new id kept for it. Claude's are keyed by the run, the others by agent and run. */
  async chatFor(key: string): Promise<string> {
    const existing = await this.get(key);
    if (existing) return existing;
    const created = randomUUID();
    await this.set(key, created);
    return created;
  }

  async get(key: string): Promise<string | undefined> {
    return (await this.load())[key];
  }

  async set(key: string, chatId: string): Promise<void> {
    const chats = await this.load();
    if (chats[key] === chatId) return;
    chats[key] = chatId;
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify(chats, null, 2));
  }

  private async load(): Promise<Record<string, string>> {
    if (this.chats) return this.chats;
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as unknown;
      this.chats = parsed && typeof parsed === "object" ? Object.fromEntries(
        Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      ) : {};
    } catch {
      this.chats = {};
    }
    return this.chats;
  }
}

/** The first program of this name on the login PATH, since an app opened from the Dock has a short PATH. */
export function findProgram(pathValue: string, name: string, exists: (path: string) => boolean = existsSync): string | undefined {
  for (const directory of pathValue.split(":")) {
    if (!directory) continue;
    const candidate = join(directory, name);
    if (exists(candidate)) return candidate;
  }
  return undefined;
}
