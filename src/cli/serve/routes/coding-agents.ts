import { codingAgentStatuses, codingAgentTarget, isCodingAgentId, setUpCodingAgent } from "../../../onboarding/coding-agents";
import { DEFAULT_TERMINAL_APP, detectCodingAgentClis, installedTerminalApps, isCodingAgentCliId, isTerminalAppId, launchCodingAgentInTerminal, type CodingAgentCliId, type TerminalAppId } from "../../../onboarding/coding-agent-cli";
import { loadGlobalConfig, persistCodingAgentsConfig } from "../../../utils/global-config";
import { readChangesetRecord } from "../../../agents/changeset";
import { changesetHandoffPrompt, changesetNeedsCodingAgent } from "../../../agents/changeset-handoff";
import { CHANGESET_ID_PATTERN, discardProjectChangeset } from "../changesets";
import { isOperatorRequest } from "../auth";
import { readCloudConnection } from "../../../cloud/config";
import { toErrorMessage } from "../../../utils/error-message.js";
import { canUseHostFolderPicker } from "../../../utils/local-request";
import { parseJSONBody, sendError, sendJSON, sendRequestParseError } from "../http";
import type { ServeContext, ServeRequest } from "../context";

const CODING_AGENT_PATHS = new Set(["/coding-agents", "/coding-agents/setup", "/coding-agents/clis", "/coding-agents/handoff", "/coding-agents/terminal", "/coding-agents/chat"]);

/** The coding agent the Mac app opens beside a run: the saved one while it is installed, else the first one installed. */
function chosenChatAgent(installed: { id: CodingAgentCliId }[]): CodingAgentCliId | undefined {
  const saved = loadGlobalConfig()?.codingAgents?.chat;
  return (installed.find((cli) => cli.id === saved) ?? installed[0])?.id;
}

/** The saved terminal when it is still installed, else Terminal, else whatever is there. */
function chosenTerminal(installed: { id: TerminalAppId }[]): TerminalAppId {
  const saved = loadGlobalConfig()?.codingAgents?.terminal;
  const pick = installed.find((app) => app.id === saved) ?? installed.find((app) => app.id === DEFAULT_TERMINAL_APP) ?? installed[0];
  return pick?.id ?? DEFAULT_TERMINAL_APP;
}

/**
 * `/api/coding-agents`: which coding agents on this computer have AgentUse,
 * and adding it to one. They write the person's own config files, so only a
 * local server answers, and only for a request from this computer.
 *
 * `/clis` and `/handoff` are the reviser's escape hatch: which coding agent
 * programs this computer has, and opening one in Terminal on a change set the
 * reviser could not fix itself. Same rule: this computer only.
 */
export async function codingAgentRoutes(ctx: ServeContext, rq: ServeRequest): Promise<boolean> {
  const { req, res, isApi, routePath } = rq;
  if (!isApi || !CODING_AGENT_PATHS.has(routePath)) return false;

  if (!canUseHostFolderPicker(ctx.effectiveHost, req.socket.remoteAddress, req.headers.host)) {
    sendError(res, 403, "CODING_AGENTS_LOCAL_ONLY", "Coding agents can only be set up from a local AgentUse server");
    return true;
  }
  if (req.method === "GET" && routePath === "/coding-agents/clis") {
    const terminals = installedTerminalApps();
    const clis = (await detectCodingAgentClis()).map(({ id, name }) => ({ id, name }));
    const chatAgent = chosenChatAgent(clis);
    sendJSON(res, 200, {
      success: true,
      canLaunch: process.platform === "darwin",
      clis,
      terminals,
      terminal: chosenTerminal(terminals),
      ...(chatAgent && { chatAgent }),
    });
    return true;
  }
  if (req.method === "POST" && routePath === "/coding-agents/terminal") {
    await saveTerminal(ctx, rq);
    return true;
  }
  if (req.method === "POST" && routePath === "/coding-agents/chat") {
    await saveChatAgent(ctx, rq);
    return true;
  }
  if (req.method === "POST" && routePath === "/coding-agents/handoff") {
    await handOffChangeset(ctx, rq);
    return true;
  }
  // An unreadable cloud.json counts as not connected, as on /api/cloud.
  const cloud = (() => { try { return readCloudConnection(); } catch { return undefined; } })();
  const target = codingAgentTarget({ url: `${ctx.serverUrl.replace(/\/+$/, "")}/mcp`, ...(ctx.apiKey && { apiKey: ctx.apiKey }) }, cloud);
  const via = cloud ? "cloud" : "this-mac";

  if (req.method === "GET" && routePath === "/coding-agents") {
    sendJSON(res, 200, { success: true, via, agents: await codingAgentStatuses(target) });
    return true;
  }
  if (req.method === "POST" && routePath === "/coding-agents/setup") {
    if (!req.headers["content-type"]?.startsWith("application/json")) {
      sendError(res, 415, "JSON_REQUIRED", "Setting up a coding agent requires a same-origin JSON request");
      return true;
    }
    let body: { id?: unknown };
    try {
      body = await parseJSONBody(req);
    } catch (err) {
      sendRequestParseError(res, err);
      return true;
    }
    if (!isCodingAgentId(body.id)) {
      sendError(res, 400, "UNKNOWN_CODING_AGENT", "Pick Claude Code or Codex");
      return true;
    }
    try {
      sendJSON(res, 200, { success: true, via, agent: await setUpCodingAgent(body.id, target) });
    } catch (err) {
      sendError(res, 500, "CODING_AGENT_SETUP_FAILED", toErrorMessage(err));
    }
    return true;
  }
  return false;
}

/** Operator only, and a same-origin JSON request, since both routes act on this computer. */
function refuseUnlessOperatorJson(ctx: ServeContext, rq: ServeRequest): boolean {
  const { req, res } = rq;
  if (!isOperatorRequest(req.headers.authorization, ctx.apiKey)) {
    sendError(res, 403, "OPERATOR_REQUIRED", "Only an authenticated operator can change how coding agents open");
    return true;
  }
  if (!req.headers["content-type"]?.startsWith("application/json")) {
    sendError(res, 415, "JSON_REQUIRED", "This requires a same-origin JSON request");
    return true;
  }
  return false;
}

async function saveTerminal(ctx: ServeContext, rq: ServeRequest): Promise<void> {
  const { req, res } = rq;
  if (refuseUnlessOperatorJson(ctx, rq)) return;
  let body: { terminal?: unknown };
  try {
    body = await parseJSONBody(req);
  } catch (err) {
    sendRequestParseError(res, err);
    return;
  }
  const terminals = installedTerminalApps();
  if (!isTerminalAppId(body.terminal) || !terminals.some((app) => app.id === body.terminal)) {
    sendError(res, 400, "TERMINAL_NOT_INSTALLED", "That terminal app is not installed on this computer");
    return;
  }
  persistCodingAgentsConfig({ terminal: body.terminal });
  sendJSON(res, 200, { success: true, terminal: body.terminal });
}

async function saveChatAgent(ctx: ServeContext, rq: ServeRequest): Promise<void> {
  const { req, res } = rq;
  if (refuseUnlessOperatorJson(ctx, rq)) return;
  let body: { agent?: unknown };
  try {
    body = await parseJSONBody(req);
  } catch (err) {
    sendRequestParseError(res, err);
    return;
  }
  if (!isCodingAgentCliId(body.agent) || !(await detectCodingAgentClis()).some((cli) => cli.id === body.agent)) {
    sendError(res, 400, "CODING_AGENT_CLI_NOT_FOUND", "That coding agent is not installed on this computer");
    return;
  }
  persistCodingAgentsConfig({ chat: body.agent });
  sendJSON(res, 200, { success: true, chatAgent: body.agent });
}

async function handOffChangeset(ctx: ServeContext, rq: ServeRequest): Promise<void> {
  const { req, res } = rq;
  if (refuseUnlessOperatorJson(ctx, rq)) return;
  let body: { cli?: unknown; projectId?: unknown; changesetId?: unknown };
  try {
    body = await parseJSONBody(req);
  } catch (err) {
    sendRequestParseError(res, err);
    return;
  }
  const project = typeof body.projectId === "string" ? ctx.projectsById.get(body.projectId) : undefined;
  if (!project) {
    sendError(res, 404, "PROJECT_NOT_FOUND", "Project not found");
    return;
  }
  if (typeof body.changesetId !== "string" || !CHANGESET_ID_PATTERN.test(body.changesetId)) {
    sendError(res, 404, "CHANGESET_NOT_FOUND", "Change set not found");
    return;
  }
  const record = await readChangesetRecord(project.root, body.changesetId);
  if (!record) {
    sendError(res, 404, "CHANGESET_NOT_FOUND", "Change set not found");
    return;
  }
  if (!changesetNeedsCodingAgent(record)) {
    sendError(res, 409, "HANDOFF_NOT_NEEDED", "The reviser did not hand this change set to a coding agent");
    return;
  }
  const cli = (await detectCodingAgentClis()).find((candidate) => candidate.id === body.cli);
  if (!cli) {
    sendError(res, 404, "CODING_AGENT_CLI_NOT_FOUND", "That coding agent is not installed on this computer");
    return;
  }
  try {
    const terminals = installedTerminalApps();
    const terminal = chosenTerminal(terminals);
    await launchCodingAgentInTerminal(cli, project.root, changesetHandoffPrompt(record), terminal);
    // Handing the fix on acts on the diagnosis, so it closes the change set the
    // way Accept does instead of leaving it waiting on the person.
    if (record.status === "no-change") await discardProjectChangeset(project.root, record.sessionId);
    sendJSON(res, 200, { success: true, cli: { id: cli.id, name: cli.name }, terminal: { id: terminal, name: terminals.find((app) => app.id === terminal)?.name ?? "Terminal" } });
  } catch (err) {
    sendError(res, 500, "CODING_AGENT_LAUNCH_FAILED", toErrorMessage(err));
  }
}
