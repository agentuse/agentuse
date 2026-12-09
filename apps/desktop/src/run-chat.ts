import { existsSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

/** What the app needs from a run to start Claude beside it. */
export interface RunChatInfo {
  sessionId: string;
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
    "Read the run, its draft and its log with the AgentUse MCP tools (get_session) before answering about it.",
    "To have the run change its work, use message_run; the person approves on the run's card. You never approve, reject or pick an option for them.",
    "Wait for the person to say what they want.",
  ].filter(Boolean).join("\n");
}

/** Claude stores a chat under a folder named after its working directory. */
export function claudeTranscriptPath(cwd: string, chatId: string, home = homedir()): string {
  return join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${chatId}.jsonl`);
}

/** Resumes the run's chat when Claude saved one, otherwise starts it under the id the app keeps. */
export function claudeLaunchArgs(chatId: string, instructions: string, resume: boolean): string[] {
  return [resume ? "--resume" : "--session-id", chatId, "--append-system-prompt", instructions];
}

/** The same chat in the person's own terminal app. */
export function terminalLaunchScript(cwd: string, claudePath: string, chatId: string, resume: boolean): string {
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  return [
    "#!/bin/sh",
    `cd ${quote(cwd)} || exit 1`,
    `exec ${quote(claudePath)} ${resume ? "--resume" : "--session-id"} ${quote(chatId)}`,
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
