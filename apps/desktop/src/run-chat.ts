import { existsSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

/** What the app needs from a run to start Claude beside it. */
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

/** Added to Claude's own instructions, so it opens already knowing the run but waits for the person. */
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

/** Where the run chat stands: Claude working, done and waiting for the next message, or stopped on a question only the person can answer. */
export type RunChatState = "working" | "done" | "needs-you";

export interface RunChatReport {
  state: RunChatState;
  /** The start of Claude's last reply, once it is done. */
  message?: string;
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Claude's --settings for the run chat: hooks that leave where the chat stands in one file the app watches.
 *  The file is replaced in one move, so the app never reads half of it. */
export function runChatHookSettings(statusFile: string): string {
  const file = shellQuote(statusFile);
  const replace = (writer: string) => `${writer} > ${file}.$$ && mv -f ${file}.$$ ${file}`;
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

/** What a hook's file says about the chat, or undefined for an event that changes nothing (like Claude idling). */
export function parseRunChatHook(text: string): RunChatReport | undefined {
  let event: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object") return undefined;
    event = parsed as Record<string, unknown>;
  } catch {
    return undefined;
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

/** The same chat in the person's own terminal app, with the same tools and instructions. */
export function terminalLaunchScript(cwd: string, claudePath: string, args: string[]): string {
  return [
    "#!/bin/sh",
    `cd ${shellQuote(cwd)} || exit 1`,
    `exec ${[claudePath, ...args].map(shellQuote).join(" ")}`,
    "",
  ].join("\n");
}

/** Which chat belongs to which run, kept across restarts so a closed tab can come back. */
export class RunChatStore {
  private chats: Record<string, string> | undefined;

  constructor(private readonly file: string) {}

  async chatFor(sessionId: string): Promise<string> {
    const chats = await this.load();
    const existing = chats[sessionId];
    if (existing) return existing;
    const created = randomUUID();
    chats[sessionId] = created;
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify(chats, null, 2));
    return created;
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

/** The first executable named claude on the login PATH, since an app opened from the Dock has a short PATH. */
export function findClaude(pathValue: string, exists: (path: string) => boolean = existsSync): string | undefined {
  for (const directory of pathValue.split(":")) {
    if (!directory) continue;
    const candidate = join(directory, "claude");
    if (exists(candidate)) return candidate;
  }
  return undefined;
}
