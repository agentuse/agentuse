import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeLaunchArgs, claudeTranscriptPath, findClaude, parseRunChatInfo, runChatInstructions, runChatMcpConfig, RunChatStore, terminalLaunchScript } from "./run-chat";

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
    expect(claudeLaunchArgs("c1", "x", false, "/m.json").slice(0, 2)).toEqual(["--session-id", "c1"]);
    expect(claudeLaunchArgs("c1", "x", true, "/m.json").slice(0, 4)).toEqual(["--resume", "c1", "--mcp-config", "/m.json"]);
  });

  it("points Claude at this Mac's AgentUse, with the key only when there is one", () => {
    expect(JSON.parse(runChatMcpConfig("http://127.0.0.1:12233/sessions/x"))).toEqual({
      mcpServers: { "agentuse-run": { type: "http", url: "http://127.0.0.1:12233/mcp" } },
    });
    expect(JSON.parse(runChatMcpConfig("http://127.0.0.1:12233", "k")).mcpServers["agentuse-run"].headers).toEqual({ Authorization: "Bearer k" });
  });

  it("finds the chat file where Claude keeps it", () => {
    expect(claudeTranscriptPath("/Users/a/my.proj", "c1", "/home")).toBe("/home/.claude/projects/-Users-a-my-proj/c1.jsonl");
  });

  it("quotes paths in the terminal script", () => {
    const script = terminalLaunchScript("/Users/a/it's here", "/bin/claude", claudeLaunchArgs("c1", "Run's notes", true, "/m.json"));
    expect(script).toContain("cd '/Users/a/it'\\''s here'");
    expect(script).toContain("exec '/bin/claude' '--resume' 'c1' '--mcp-config' '/m.json' '--append-system-prompt' 'Run'\\''s notes'");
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
