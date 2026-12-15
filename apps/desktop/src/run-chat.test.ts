import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { claudeLaunchArgs, claudeTranscriptPath, codexLaunchArgs, findRunChatAgent, parseRunChatHook, parseRunChatInfo, piLaunchArgs, piRunChatExtension, runChatHookSettings, runChatInstructions, runChatMcpConfig, RunChatStore, terminalLaunchScript } from "./run-chat";

describe("run chat", () => {
  const project = mkdtempSync(join(tmpdir(), "run-chat-"));

  it("reads a run on this Mac from the session JSON", () => {
    const info = parseRunChatInfo({ session: { sessionId: "s1", project: "proj", projectPath: project, status: "waiting", agent: { name: "Weekly Digest", filePath: "/p/a.agentuse" } } });
    expect(info).toEqual({ sessionId: "s1", project: "proj", agentName: "Weekly Digest", agentFile: "/p/a.agentuse", projectPath: project, status: "waiting" });
  });

  it("refuses a run whose project is not on this Mac", () => {
    expect(parseRunChatInfo({ session: { sessionId: "s1", projectPath: "/no/such/project", status: "waiting" } })).toBeUndefined();
    expect(parseRunChatInfo({})).toBeUndefined();
  });

  it("tells Claude the run, how to read it, and that it never approves", () => {
    const text = runChatInstructions({ sessionId: "s1", project: "proj", agentName: "Weekly Digest", projectPath: project, status: "waiting" });
    expect(text).toContain("run s1");
    expect(text).toContain("agentuse-run MCP tools");
    expect(text).toContain('session_id "s1" and project "proj"');
    expect(text).toContain("message_run");
    expect(text).toContain("You never approve");
  });

  it("starts a new chat under the kept id, and resumes a saved one", () => {
    expect(claudeLaunchArgs("c1", "x", false, "/m.json", "/s.json").slice(0, 2)).toEqual(["--session-id", "c1"]);
    expect(claudeLaunchArgs("c1", "x", true, "/m.json", "/s.json").slice(0, 6)).toEqual(["--resume", "c1", "--mcp-config", "/m.json", "--settings", "/s.json"]);
  });

  it("points Claude at this Mac's AgentUse, with the key only when there is one", () => {
    expect(JSON.parse(runChatMcpConfig("http://127.0.0.1:12233/sessions/x"))).toEqual({
      mcpServers: { "agentuse-run": { type: "http", url: "http://127.0.0.1:12233/mcp", headers: { "X-AgentUse-Run-Chat": "1" } } },
    });
    expect(JSON.parse(runChatMcpConfig("http://127.0.0.1:12233", "k")).mcpServers["agentuse-run"].headers).toEqual({ "X-AgentUse-Run-Chat": "1", Authorization: "Bearer k" });
  });

  it("finds the chat file where Claude keeps it", () => {
    expect(claudeTranscriptPath("/Users/a/my.proj", "c1", "/home")).toBe("/home/.claude/projects/-Users-a-my-proj/c1.jsonl");
  });

  it("finds the same chat when the project is opened through a link to its folder", () => {
    const link = join(mkdtempSync(join(tmpdir(), "run-chat-link-")), "linked");
    symlinkSync(project, link);
    expect(claudeTranscriptPath(link, "c1", "/home")).toBe(claudeTranscriptPath(realpathSync(project), "c1", "/home"));
  });

  it("quotes paths in the terminal script", () => {
    const script = terminalLaunchScript("/Users/a/it's here", "/bin/claude", claudeLaunchArgs("c1", "Run's notes", true, "/m.json", "/s.json"));
    expect(script.split("\n")[1]).toBe('rm -f "$0"');
    expect(script).toContain("cd '/Users/a/it'\\''s here'");
    expect(script).toContain("exec '/bin/claude' '--resume' 'c1' '--mcp-config' '/m.json' '--settings' '/s.json' '--append-system-prompt' 'Run'\\''s notes'");
  });

  it("has Claude's hooks leave where the chat stands in the status file", () => {
    const statusFile = join(mkdtempSync(join(tmpdir(), "run-chat-hooks-")), "it's s1.json");
    const { hooks } = JSON.parse(runChatHookSettings(statusFile)) as { hooks: Record<string, [{ hooks: [{ command: string }] }]> };
    const fire = (event: string, input: string) => {
      execFileSync("/bin/sh", ["-c", hooks[event]![0].hooks[0].command], { input });
      return parseRunChatHook(readFileSync(statusFile, "utf8"));
    };
    expect(fire("UserPromptSubmit", "{}")).toEqual({ state: "working" });
    expect(fire("PostToolUse", JSON.stringify({ tool_response: "x".repeat(100_000) }))).toEqual({ state: "working" });
    expect(fire("Stop", JSON.stringify({ hook_event_name: "Stop", last_assistant_message: "## **Done.** The new image is on brand.\n\nMore." })))
      .toEqual({ state: "done", message: "Done. The new image is on brand." });
    expect(fire("Notification", JSON.stringify({ hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" })))
      .toEqual({ state: "needs-you" });
  });

  it("ignores Claude idling and anything it cannot read", () => {
    expect(parseRunChatHook(JSON.stringify({ hook_event_name: "Notification", notification_type: "idle_prompt", message: "Claude is waiting for your input" }))).toBeUndefined();
    expect(parseRunChatHook("")).toBeUndefined();
    expect(parseRunChatHook('{"hook_event_name":"SessionStart"}')).toBeUndefined();
  });

  it("keeps one chat per run across restarts", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "run-chats-")), "run-chats.json");
    const first = await new RunChatStore(file).chatFor("s1");
    expect(await new RunChatStore(file).chatFor("s1")).toBe(first);
    expect(await new RunChatStore(file).chatFor("s2")).not.toBe(first);
  });

  it("opens the chosen coding agent while it is installed, else the first one installed", () => {
    const installed = (paths: string[]) => (path: string) => paths.includes(path);
    expect(findRunChatAgent("/bin", "codex", installed(["/bin/claude", "/bin/codex"]))).toEqual({ id: "codex", name: "Codex", path: "/bin/codex" });
    expect(findRunChatAgent("/bin", "codex", installed(["/bin/claude"]))?.id).toBe("claude-code");
    expect(findRunChatAgent("/bin", undefined, installed(["/bin/pi"]))).toEqual({ id: "pi", name: "Pi", path: "/bin/pi" });
    expect(findRunChatAgent("/bin", "pi", installed([]))).toBeUndefined();
  });

  it("gives Codex the run's tools, the instructions and a notify that lands in the status file", () => {
    const statusFile = join(project, "it's status.json");
    const args = codexLaunchArgs({ dashboardUrl: "http://127.0.0.1:12233", withKey: true, instructions: 'Say "hi".\nThen wait.', statusFile });
    const config = args.filter((_, index) => args[index - 1] === "-c");
    expect(config).toContain('mcp_servers.agentuse-run.url="http://127.0.0.1:12233/mcp"');
    expect(config).toContain('mcp_servers.agentuse-run.http_headers={"X-AgentUse-Run-Chat"="1"}');
    expect(config).toContain('mcp_servers.agentuse-run.bearer_token_env_var="AGENTUSE_RUN_KEY"');
    expect(config).toContain('developer_instructions="Say \\"hi\\".\\nThen wait."');
    expect(args.join(" ")).not.toContain("Bearer");
    // The notify entry is a TOML array of strings, which JSON reads too: run it as Codex would.
    const notify = JSON.parse(config.find((entry) => entry.startsWith("notify="))!.slice("notify=".length)) as string[];
    const report = JSON.stringify({ type: "agent-turn-complete", "thread-id": "t-1", "last-assistant-message": "All done." });
    execFileSync(notify[0]!, [...notify.slice(1), report]);
    expect(parseRunChatHook(readFileSync(statusFile, "utf8"))).toEqual({ state: "done", message: "All done.", chatId: "t-1" });
    expect(codexLaunchArgs({ threadId: "t-1", dashboardUrl: "http://127.0.0.1:12233", withKey: false, instructions: "x", statusFile }).slice(0, 2)).toEqual(["resume", "t-1"]);
    expect(codexLaunchArgs({ dashboardUrl: "http://127.0.0.1:12233", withKey: false, instructions: "x", statusFile }).join(" ")).not.toContain("bearer_token_env_var");
  });

  it("gives Pi the same session every time, and an extension that reports like Claude's hooks", async () => {
    expect(piLaunchArgs("c-1", "Wait.", "/x/ext.js")).toEqual(["--session-id", "c-1", "--append-system-prompt", "Wait.", "-e", "/x/ext.js"]);
    const statusFile = join(project, "pi-status.json");
    const extensionFile = join(project, "pi-extension.mjs");
    writeFileSync(extensionFile, piRunChatExtension("http://127.0.0.1:12233", statusFile));
    const handlers = new Map<string, (event: unknown) => void>();
    const servers: Array<[string, { url: string; headers: Record<string, string> }]> = [];
    process.env.AGENTUSE_RUN_KEY = "k-1";
    try {
      const { default: register } = await import(extensionFile) as { default: (pi: unknown) => void };
      register({ registerMcpServer: (name: string, config: { url: string; headers: Record<string, string> }) => servers.push([name, config]), on: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler) });
    } finally {
      delete process.env.AGENTUSE_RUN_KEY;
    }
    expect(servers).toEqual([["agentuse-run", { url: "http://127.0.0.1:12233/mcp", headers: { "X-AgentUse-Run-Chat": "1", Authorization: "Bearer k-1" } }]]);
    handlers.get("agent_start")!({});
    expect(parseRunChatHook(readFileSync(statusFile, "utf8"))).toEqual({ state: "working" });
    handlers.get("agent_end")!({ messages: [{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "text", text: "Read the run." }] }] });
    handlers.get("agent_settled")!({ aborted: false });
    expect(parseRunChatHook(readFileSync(statusFile, "utf8"))).toEqual({ state: "done", message: "Read the run." });
  });
});
