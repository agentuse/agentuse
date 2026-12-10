import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { claudeLaunchArgs, claudeTranscriptPath, findClaude, parseRunChatHook, parseRunChatInfo, runChatHookSettings, runChatInstructions, runChatMcpConfig, RunChatStore, terminalLaunchScript } from "./run-chat";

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

  it("quotes paths in the terminal script", () => {
    const script = terminalLaunchScript("/Users/a/it's here", "/bin/claude", claudeLaunchArgs("c1", "Run's notes", true, "/m.json", "/s.json"));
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

  it("finds claude on the login PATH", () => {
    expect(findClaude("/a:/b", (path) => path === "/b/claude")).toBe("/b/claude");
    expect(findClaude("/a", () => false)).toBeUndefined();
  });
});
