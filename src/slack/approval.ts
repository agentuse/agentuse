import type { SocketModeClient, LogLevel as SlackSocketLogLevel, Logger as SlackSocketLogger } from '@slack/socket-mode';
import type { WebClient } from '@slack/web-api';
import { formatShortDuration } from '../utils/duration';
import { logger } from '../utils/logger';
import { truncateForMessage as truncate } from '../tools/tool-output-limits';
import { toErrorMessage } from '../utils/error-message';
import {
  bestEffortClearSlackThreadStatus,
  bestEffortSlackThreadStatus,
  getSlackWebClient,
  loadSlackSdk,
  loadedSlackSdk,
  postSlackRootMessage,
  postSlackThreadMessages,
  updateSlackRootMessage
} from './lifecycle';

export { loadSlackSdk } from './lifecycle';

export interface SlackApprovalRequest {
  botToken: string;
  channelId: string;
  sessionId?: string;
  projectId?: string;
  agentName?: string;
  prompt: string;
  /** What each answer does and what to check first, as Markdown. */
  outcomes?: string;
  /** The gate's at-a-glance blocks, as Markdown. */
  glance?: string;
  summary?: string;
  draft?: string;
  draftUrl?: string;
  artifactUrl?: string;
  context?: string;
  risk?: string;
  resumeToken: string;
  approvalUrl?: string;
  expiresAt?: string;
  interactive?: boolean;
}

export interface SlackApprovalMessage {
  channel: string;
  ts: string;
  actionTs?: string;
}

export interface SlackApprovalDecision {
  sessionId: string;
  projectId?: string;
  resumeToken: string;
  toolResult: {
    status: string;
    comment?: string;
    reviewer?: {
      id?: string;
      username?: string;
      teamId?: string;
    };
  };
}

export interface SlackApprovalThreadComment {
  channel: string;
  threadTs: string;
  messageTs?: string;
  text: string;
  userId?: string;
  username?: string;
  teamId?: string;
}

export interface SlackApprovalThreadCommentResult {
  handled: boolean;
  done?: Promise<void>;
}

export interface SlackRunThreadCommentResult {
  handled: boolean;
  done?: Promise<void>;
}

const ACTION_ID_PREFIX = 'agentuse_approval_action';
const SLACK_SOCKET_ERROR_DEDUPE_MS = 60_000;
// Detect a silent/zombie connection before Slack's 30s default so a degraded
// socket reconnects sooner. Slack pings roughly every 10s, so this must
// tolerate one late/missed ping — 10s caused constant reconnect churn.
const SLACK_SERVER_PING_TIMEOUT_MS = 20_000;
// Health watchdog: the SDK auto-reconnects internally; these thresholds are a
// backstop for when that gets stuck (a documented failure mode). Only act on a
// genuinely stuck connection, never on normal sub-second reconnect blips. The
// watchdog only ever recreates the socket in-process — it never exits, so it
// stays independent of how the daemon is run (pm2/systemd/bare/Docker).
const SLACK_HEALTH_CHECK_MS = 20_000;
const SLACK_STALE_RECONNECT_MS = 60_000;   // down this long -> recreate the socket
const SLACK_RESTART_DISCONNECT_MS = 5_000; // cap on tearing down a wedged socket before recreate
// No Comment button: opening the comment modal requires consuming the click's
// trigger_id within ~3s, and Socket Mode delivery is best-effort, so the modal
// intermittently failed with expired_trigger_id. Commenting is done by replying
// in the approval thread instead (onThreadComment), which has no expiry.
const SLACK_APPROVAL_ACTIONS: Array<{ id: string; label: string; style?: 'primary' | 'danger' }> = [
  { id: 'approve', label: 'Approve', style: 'primary' },
  { id: 'reject', label: 'Reject', style: 'danger' }
];

// @slack/socket-mode's LogLevel is a string enum ('debug' | 'info' | ...).
// Spelling the values out keeps the type without importing the module to read
// them, which is what pinned the SDK to module-evaluation time.
const SLACK_LOG_LEVEL = {
  DEBUG: 'debug' as SlackSocketLogLevel,
  INFO: 'info' as SlackSocketLogLevel,
  WARN: 'warn' as SlackSocketLogLevel,
  ERROR: 'error' as SlackSocketLogLevel
};

const SLACK_LOG_SEVERITY: Record<string, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3
};

class SlackSocketSdkLogger implements SlackSocketLogger {
  private level: SlackSocketLogLevel;
  private name = 'socket-mode';

  constructor(private readonly debugEnabled: boolean) {
    this.level = debugEnabled ? SLACK_LOG_LEVEL.DEBUG : SLACK_LOG_LEVEL.ERROR;
  }

  setLevel(level: SlackSocketLogLevel): void {
    this.level = level;
  }

  getLevel(): SlackSocketLogLevel {
    return this.level;
  }

  setName(name: string): void {
    this.name = name;
  }

  debug(...msg: any[]): void {
    if (this.shouldLog(SLACK_LOG_LEVEL.DEBUG)) {
      logger.debug(this.format(msg));
    }
  }

  info(...msg: any[]): void {
    if (this.shouldLog(SLACK_LOG_LEVEL.INFO)) {
      logger.debug(this.format(msg));
    }
  }

  warn(...msg: any[]): void {
    if (this.shouldLog(SLACK_LOG_LEVEL.WARN)) {
      logger.warn(this.format(msg));
    }
  }

  error(...msg: any[]): void {
    if (this.shouldLog(SLACK_LOG_LEVEL.ERROR)) {
      logger.error(this.format(msg));
    }
  }

  private shouldLog(level: SlackSocketLogLevel): boolean {
    return this.debugEnabled && (SLACK_LOG_SEVERITY[level] ?? 0) >= (SLACK_LOG_SEVERITY[this.level] ?? 0);
  }

  private format(msg: any[]): string {
    const body = msg.map((part) => {
      if (part instanceof Error) {
        return part.message;
      }
      if (typeof part === 'string') {
        return part;
      }
      try {
        return JSON.stringify(part);
      } catch {
        return String(part);
      }
    }).join(' ');
    return `Slack ${this.name}: ${body}`;
  }
}

function actionIdFor(action: { id: string }, index: number): string {
  const safeId = action.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'action';
  return `${ACTION_ID_PREFIX}_${index}_${safeId}`;
}

function encodeActionValue(options: {
  sessionId?: string;
  projectId?: string;
  agentName?: string;
  approvalUrl?: string;
  rootChannelId?: string;
  rootMessageTs?: string;
  prompt?: string;
  resumeToken: string;
  action: string;
}): string {
  return JSON.stringify({
    ...(options.sessionId && { sessionId: options.sessionId }),
    ...(options.projectId && { projectId: options.projectId }),
    ...(options.agentName && { agentName: truncate(options.agentName, 120) }),
    ...(options.approvalUrl && { approvalUrl: options.approvalUrl }),
    ...(options.rootChannelId && { rootChannelId: options.rootChannelId }),
    ...(options.rootMessageTs && { rootMessageTs: options.rootMessageTs }),
    ...(options.prompt && { prompt: truncate(options.prompt, 500) }),
    resumeToken: options.resumeToken,
    action: options.action
  });
}

function parseActionValue(value: unknown): {
  sessionId: string;
  projectId?: string;
  agentName?: string;
  approvalUrl?: string;
  rootChannelId?: string;
  rootMessageTs?: string;
  prompt?: string;
  resumeToken: string;
  action: string;
} {
  if (typeof value !== 'string') {
    throw new Error('Slack approval action is missing a value');
  }
  const parsed = JSON.parse(value) as {
    sessionId?: unknown;
    projectId?: unknown;
    agentName?: unknown;
    approvalUrl?: unknown;
    rootChannelId?: unknown;
    rootMessageTs?: unknown;
    prompt?: unknown;
    resumeToken?: unknown;
    action?: unknown;
  };
  if (typeof parsed.sessionId !== 'string' || parsed.sessionId.length === 0) {
    throw new Error('Slack approval action is missing sessionId');
  }
  if (typeof parsed.resumeToken !== 'string' || parsed.resumeToken.length === 0) {
    throw new Error('Slack approval action is missing resumeToken');
  }
  if (typeof parsed.action !== 'string' || parsed.action.length === 0) {
    throw new Error('Slack approval action is missing action');
  }
  return {
    sessionId: parsed.sessionId,
    ...(typeof parsed.projectId === 'string' && parsed.projectId.length > 0 && { projectId: parsed.projectId }),
    ...(typeof parsed.agentName === 'string' && parsed.agentName.length > 0 && { agentName: parsed.agentName }),
    ...(typeof parsed.approvalUrl === 'string' && parsed.approvalUrl.length > 0 && { approvalUrl: parsed.approvalUrl }),
    ...(typeof parsed.rootChannelId === 'string' && parsed.rootChannelId.length > 0 && { rootChannelId: parsed.rootChannelId }),
    ...(typeof parsed.rootMessageTs === 'string' && parsed.rootMessageTs.length > 0 && { rootMessageTs: parsed.rootMessageTs }),
    ...(typeof parsed.prompt === 'string' && parsed.prompt.length > 0 && { prompt: parsed.prompt }),
    resumeToken: parsed.resumeToken,
    action: parsed.action
  };
}

/**
 * Header line for approval cards: lead with the agent's name so a channel of
 * cards is scannable by which agent wants what; fall back to the generic
 * product-prefixed title when the name is unavailable (e.g. legacy buttons).
 */
function approvalCardTitle(agentName: string | undefined, base: string): string {
  return (agentName ? `${agentName} · ${base}` : `AgentUse ${base}`).slice(0, 150);
}

function buildStatusBlocks(options: {
  phase: 'waiting' | 'resuming' | 'completed' | 'failed';
  prompt: string;
  sessionId?: string;
  agentName?: string;
  approvalUrl?: string;
  decision?: string;
  reviewer?: SlackApprovalDecision['toolResult']['reviewer'];
  durationMs?: number;
  error?: unknown;
  expiresAt?: string;
}): any[] {
  const base = options.phase === 'waiting'
    ? 'approval requested'
    : options.phase === 'resuming'
      ? `approval ${statusLabel(options.decision ?? 'submitted')}`
      : options.phase === 'completed'
        ? 'approval completed'
        : 'approval failed';
  const reviewer = options.reviewer?.id
    ? `<@${options.reviewer.id}>`
    : options.reviewer?.username;
  // The title carries the status, so there is no separate Status field; the
  // prompt gets a full-width section instead of being squeezed into the grid.
  const fields = [
    ...(options.decision ? [{
      type: 'mrkdwn',
      text: `*Decision*\n${options.decision}`
    }] : []),
    ...(reviewer ? [{
      type: 'mrkdwn',
      text: `*Reviewer*\n${reviewer}`
    }] : []),
    ...(options.durationMs !== undefined ? [{
      type: 'mrkdwn',
      text: `*Duration*\n${formatShortDuration(options.durationMs)}`
    }] : []),
    {
      type: 'mrkdwn',
      text: `*Session*\n\`${options.sessionId ?? 'unknown'}\``
    },
    ...(options.expiresAt ? [{
      type: 'mrkdwn',
      text: `*Expires*\n${options.expiresAt}`
    }] : []),
  ];

  const blocks: any[] = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: approvalCardTitle(options.agentName, base)
      }
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: truncate(options.prompt, 600)
      }
    },
    {
      type: 'section',
      fields
    }
  ];

  if (options.phase === 'failed' && options.error !== undefined) {
    const message = toErrorMessage(options.error);
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Error*\n\`\`\`${truncate(message, 2500)}\`\`\``
      }
    });
  }

  if (options.approvalUrl) {
    blocks.push(webUiLinkBlock(options.approvalUrl));
  }

  return blocks;
}

function buildDetailThreadMessages(request: SlackApprovalRequest): Array<{ text: string; blocks: any[] }> {
  const messages: Array<{ text: string; blocks: any[] }> = [];

  if (request.outcomes) {
    messages.push({
      text: `What happens: ${truncate(request.outcomes, 120)}`,
      blocks: [sectionBlock('What happens', request.outcomes, 2800)]
    });
  }

  if (request.glance) {
    messages.push({
      text: `At a glance: ${truncate(request.glance, 120)}`,
      blocks: [sectionBlock('At a glance', request.glance, 2800)]
    });
  }

  if (request.summary) {
    messages.push({
      text: `Summary: ${truncate(request.summary, 120)}`,
      blocks: [sectionBlock('Summary', request.summary, 2800)]
    });
  }

  if (request.artifactUrl) {
    messages.push({
      text: `Review artifact: ${request.artifactUrl}`,
      blocks: [sectionBlock('Review artifact', request.artifactUrl, 2800)]
    });
  }

  if (request.draft) {
    messages.push({
      text: `Draft: ${truncate(request.draft, 120)}`,
      blocks: [sectionBlock('Draft', request.draft, 2800)]
    });
  }

  if (request.draftUrl) {
    messages.push({
      text: `Draft URL: ${request.draftUrl}`,
      blocks: [sectionBlock('Draft URL', request.draftUrl, 2800)]
    });
  }

  if (request.context) {
    messages.push({
      text: `Context: ${truncate(request.context, 120)}`,
      blocks: [sectionBlock('Context', request.context, 2000)]
    });
  }

  if (request.risk) {
    messages.push({
      text: `Risk / notes: ${truncate(request.risk, 120)}`,
      blocks: [sectionBlock('Risk / notes', request.risk, 2000)]
    });
  }

  return messages;
}

function buildActionThreadMessage(request: SlackApprovalRequest & { rootChannelId: string; rootMessageTs: string }): { text: string; blocks: any[] } {
  const webHint = request.approvalUrl
    ? ` You can also review and decide on the <${request.approvalUrl}|web UI>.`
    : '';
  return {
    text: `Approval decision: ${request.prompt}`,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*Decision*\nApprove or reject below, or reply in this thread to send a comment.${webHint}`
        }
      },
      ...buildActionBlocks(request)
    ]
  };
}

function isActionThreadMessage(message: { blocks?: any[] }): boolean {
  return message.blocks?.some((block: any) =>
    block?.type === 'actions' &&
    Array.isArray(block.elements) &&
    block.elements.some((element: any) =>
      typeof element?.action_id === 'string' && element.action_id.startsWith(ACTION_ID_PREFIX)
    )
  ) ?? false;
}

/**
 * Convert agent-authored Markdown to Slack mrkdwn, which uses a different
 * syntax: *bold* (single asterisks), _italic_, ~strike~, <url|text> links, no
 * headings, no table rendering. Without this, drafts show literal ** and []().
 */
function markdownToMrkdwn(input: string): string {
  // Stash segments that must not be rewritten (code) or re-matched by later
  // passes (already-converted emphasis). Restored in reverse order so outer
  // segments resolve before the inner segments they contain.
  const stash: string[] = [];
  const protect = (segment: string): string => `\u0000${stash.push(segment) - 1}\u0000`;

  let text = input
    .replace(/```[\s\S]*?```/g, protect)
    .replace(/`[^`\n]+`/g, protect);

  // Links and images: [text](url) -> <url|text>
  text = text.replace(/!?\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, (_, label: string, url: string) =>
    protect(label ? `<${url}|${label}>` : `<${url}>`));

  // Headings -> bold lines (protected so the italic pass can't re-match them)
  text = text.replace(/^#{1,6}\s+(.+)$/gm, (_, heading: string) => protect(`*${heading.trim()}*`));

  // Bullet lists -> • (before emphasis, so a line-start "* " is not italics)
  text = text.replace(/^(\s*)[-*+]\s+/gm, '$1• ');

  // Emphasis. Bold first (protected), then the remaining single-* italics.
  text = text.replace(/\*\*\*([^*]+)\*\*\*/g, (_, s: string) => protect(`*_${s}_*`));
  text = text.replace(/\*\*([^*]+)\*\*/g, (_, s: string) => protect(`*${s}*`));
  text = text.replace(/__([^_]+)__/g, (_, s: string) => protect(`*${s}*`));
  text = text.replace(/(^|[^\w*])\*([^*\n]+)\*(?![\w*])/g, (_, pre: string, s: string) => `${pre}${protect(`_${s}_`)}`);

  // Strikethrough
  text = text.replace(/~~([^~]+)~~/g, '~$1~');

  // Markdown tables have no Slack rendering; show them monospaced so the
  // column alignment survives. Matches 2+ consecutive |-prefixed lines.
  text = text.replace(/(^\|.+\|[ \t]*\n(?:^\|.+\|[ \t]*\n?)+)/gm, (table: string) =>
    `\`\`\`\n${table.trimEnd()}\n\`\`\`\n`);

  for (let i = stash.length - 1; i >= 0; i--) {
    text = text.replace(`\u0000${i}\u0000`, () => stash[i]);
  }
  return text;
}

function sectionBlock(title: string, value: string, maxLength: number): any {
  return {
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: `*${title}*\n${truncate(markdownToMrkdwn(value), maxLength)}`
    }
  };
}

function buildActionBlocks(request: SlackApprovalRequest & { rootChannelId?: string; rootMessageTs?: string }): any[] {
  return [{
    type: 'actions',
    elements: SLACK_APPROVAL_ACTIONS.map((action, index) => ({
      type: 'button',
      action_id: actionIdFor(action, index),
      text: {
        type: 'plain_text',
        text: action.label.slice(0, 75)
      },
      value: encodeActionValue({
        ...(request.sessionId && { sessionId: request.sessionId }),
        ...(request.projectId && { projectId: request.projectId }),
        ...(request.agentName && { agentName: request.agentName }),
        ...(request.approvalUrl && { approvalUrl: request.approvalUrl }),
        ...(request.rootChannelId && { rootChannelId: request.rootChannelId }),
        ...(request.rootMessageTs && { rootMessageTs: request.rootMessageTs }),
        prompt: request.prompt,
        resumeToken: request.resumeToken,
        action: action.id
      }),
      ...(action.style && { style: action.style })
    }))
  }, {
    type: 'context',
    elements: [
      {
        type: 'mrkdwn',
          text: request.expiresAt
            ? `Session \`${request.sessionId ?? 'unknown'}\` expires ${request.expiresAt}`
            : `Session \`${request.sessionId ?? 'unknown'}\` has no approval timeout`
      }
    ]
  }];
}

function buildReviewLinkBlocks(request: SlackApprovalRequest): any[] {
  const fields = [
    {
      type: 'mrkdwn',
      text: `*Session*\n\`${request.sessionId ?? 'unknown'}\``
    },
    ...(request.projectId ? [{
      type: 'mrkdwn',
      text: `*Project*\n\`${request.projectId}\``
    }] : []),
    ...(request.expiresAt ? [{
      type: 'mrkdwn',
      text: `*Expires*\n${request.expiresAt}`
    }] : [])
  ];

  return [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: approvalCardTitle(request.agentName, 'approval requested')
      }
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: truncate(request.prompt, 800)
      }
    },
    {
      type: 'section',
      fields
    },
    ...(request.approvalUrl ? [webUiLinkBlock(request.approvalUrl)] : [])
  ];
}

/**
 * Permanent link to the session page on the root card. A link (unlike the old
 * waiting-only button) survives every status update, so the card stays a
 * jump-off point to the session after the decision is made.
 */
function webUiLinkBlock(approvalUrl: string): any {
  return {
    type: 'context',
    elements: [{
      type: 'mrkdwn',
      text: `<${approvalUrl}|Open in AgentUse web UI>`
    }]
  };
}

function buildApprovalThreadMessages(
  request: SlackApprovalRequest & { rootChannelId: string; rootMessageTs: string }
): Array<{ text: string; blocks: any[] }> {
  return [
    ...buildDetailThreadMessages(request),
    ...(request.interactive ? [buildActionThreadMessage(request)] : [])
  ];
}

function buildReviewStatusBlocks(options: {
  prompt: string;
  sessionId?: string;
  projectId?: string;
  agentName?: string;
  status: 'waiting' | 'resuming' | 'completed' | 'failed';
  decision?: string;
  error?: unknown;
  approvalUrl?: string;
  expiresAt?: string;
}): any[] {
  // The title carries the status, so there is no separate Status field.
  const fields = [
    ...(options.decision ? [{
      type: 'mrkdwn',
      text: `*Decision*\n${options.decision}`
    }] : []),
    {
      type: 'mrkdwn',
      text: `*Session*\n\`${options.sessionId ?? 'unknown'}\``
    },
    ...(options.projectId ? [{
      type: 'mrkdwn',
      text: `*Project*\n\`${options.projectId}\``
    }] : []),
    ...(options.expiresAt ? [{
      type: 'mrkdwn',
      text: `*Expires*\n${options.expiresAt}`
    }] : [])
  ];
  // Absent stays absent: the error block below is gated on this value, and
  // toErrorMessage turns null/undefined into a real string.
  const error = options.error == null ? undefined : toErrorMessage(options.error);

  return [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: approvalCardTitle(
          options.agentName,
          options.status === 'waiting' ? 'approval requested' : `approval ${options.status}`
        )
      }
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: truncate(options.prompt, 800)
      }
    },
    {
      type: 'section',
      fields
    },
    ...(error ? [{
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Error*\n\`\`\`${truncate(error, 2500)}\`\`\``
      }
    }] : []),
    ...(options.approvalUrl ? [webUiLinkBlock(options.approvalUrl)] : [])
  ];
}

export const __testing = {
  buildActionBlocks,
  buildActionThreadMessage,
  markdownToMrkdwn,
  buildApprovalThreadMessages,
  buildDetailThreadMessages,
  buildReviewLinkBlocks,
  buildReviewStatusBlocks,
  buildStatusBlocks,
  slackApprovalPostErrorMessage,
  resolvedBlocks,
  resumeFailedBlocks
};

export async function sendSlackApprovalRequest(request: SlackApprovalRequest): Promise<SlackApprovalMessage> {
  if (!request.sessionId) {
    throw new Error('Slack approval requires a session id');
  }

  const web = await getSlackWebClient(request.botToken);
  const message = await postSlackApprovalMessage(web, request.channelId, {
    channel: request.channelId,
    text: `AgentUse approval requested: ${request.prompt}`,
    blocks: buildReviewLinkBlocks(request)
  });

  const threadMessages = buildApprovalThreadMessages({
    ...request,
    rootChannelId: message.channel,
    rootMessageTs: message.ts
  });
  const posted = await postSlackThreadMessages(
    web,
    message.channel,
    message.ts,
    threadMessages,
    { logPrefix: 'Slack approval detail thread message' }
  );

  const actionIndex = threadMessages.findIndex(isActionThreadMessage);
  return {
    ...message,
    ...(actionIndex >= 0 && posted[actionIndex]?.ts && { actionTs: posted[actionIndex]!.ts })
  };
}

export async function sendSlackApprovalRequestToThread(
  request: SlackApprovalRequest,
  root: SlackApprovalMessage
): Promise<SlackApprovalMessage> {
  const threadMessages = buildApprovalThreadMessages({
    ...request,
    rootChannelId: root.channel,
    rootMessageTs: root.ts
  });
  const posted = await postSlackThreadMessages(
    await getSlackWebClient(request.botToken),
    root.channel,
    root.ts,
    threadMessages,
    { logPrefix: 'Slack approval detail thread message' }
  );

  const actionIndex = threadMessages.findIndex(isActionThreadMessage);
  return {
    ...root,
    ...(actionIndex >= 0 && posted[actionIndex]?.ts && { actionTs: posted[actionIndex]!.ts })
  };
}

export async function updateSlackApprovalRequestStatus(options: {
  botToken: string;
  channelId: string;
  ts: string;
  prompt: string;
  sessionId?: string;
  projectId?: string;
  agentName?: string;
  approvalUrl?: string;
  actionTs?: string;
  expiresAt?: string;
  status: 'waiting' | 'resuming' | 'completed' | 'failed';
  decision?: string;
  error?: unknown;
}): Promise<void> {
  const web = await getSlackWebClient(options.botToken);
  await updateSlackRootMessage(web, {
    channel: options.channelId,
    ts: options.ts,
    text: `AgentUse approval ${options.status}`,
    blocks: buildReviewStatusBlocks({
      prompt: options.prompt,
      ...(options.sessionId && { sessionId: options.sessionId }),
      ...(options.projectId && { projectId: options.projectId }),
      ...(options.agentName && { agentName: options.agentName }),
      ...(options.approvalUrl && { approvalUrl: options.approvalUrl }),
      ...(options.expiresAt && { expiresAt: options.expiresAt }),
      status: options.status,
      ...(options.decision && { decision: options.decision }),
      ...(options.error !== undefined && { error: options.error })
    })
  });
  if (options.status === 'resuming') {
    void bestEffortSlackThreadStatus(web, options.channelId, options.ts, 'is working...');
  } else {
    void bestEffortClearSlackThreadStatus(web, options.channelId, options.ts);
  }
  if (options.actionTs && options.decision) {
    await updateSlackRootMessage(web, {
      channel: options.channelId,
      ts: options.actionTs,
      text: `AgentUse approval received: ${options.decision}`,
      blocks: resolvedBlocks(options.decision, { username: 'web' })
    });
  }
}

async function postSlackApprovalMessage(web: WebClient, channelId: string, payload: any) {
  try {
    return await postSlackRootMessage(web, channelId, payload);
  } catch (err) {
    const message = slackApprovalPostErrorMessage(channelId, err);
    if (message) throw new Error(message);
    throw err;
  }
}

function slackApprovalPostErrorMessage(channelId: string, err: unknown): string | undefined {
  const errorCode = slackApiErrorCode(err);
  if (errorCode !== 'channel_not_found') return undefined;
  return `Slack could not post approval request to channel "${channelId}" (channel_not_found). Check that SLACK_BOT_TOKEN belongs to the same Slack workspace as the channel and that the bot is a member of private channels.`;
}

function slackApiErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const data = (err as { data?: { error?: unknown } }).data;
  return typeof data?.error === 'string' ? data.error : undefined;
}

type SlackApprovalReviewer = NonNullable<SlackApprovalDecision['toolResult']['reviewer']>;

function reviewerFromBody(body: any): SlackApprovalReviewer {
  return {
    ...(typeof body?.user?.id === 'string' && { id: body.user.id }),
    ...(typeof body?.user?.username === 'string' && { username: body.user.username }),
    ...(typeof body?.team?.id === 'string' && { teamId: body.team.id })
  };
}


function statusLabel(status: string): string {
  switch (status) {
    case 'approve':
      return 'approved';
    case 'reject':
      return 'rejected';
    case 'comment':
      return 'commented';
    default:
      return status;
  }
}

function resolvedBlocks(status: string, reviewer?: SlackApprovalDecision['toolResult']['reviewer'], comment?: string): any[] {
  const who = reviewer?.id ? `<@${reviewer.id}>` : reviewer?.username ?? 'A reviewer';
  const commentText = comment ? `\n>${truncate(comment, 1500)}` : '';
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: status === 'comment'
          ? `*Comment received*\n${who} commented. AgentUse is resuming the session with this feedback.${commentText}`
          : `*Decision recorded*\n${who} submitted \`${status}\`. The channel message is the source of truth for status.${commentText}`
      }
    }
  ];
}

function resumeFailedBlocks(options: {
  status: string;
  sessionId: string;
  error: unknown;
  reviewer?: SlackApprovalDecision['toolResult']['reviewer'];
}): any[] {
  const who = options.reviewer?.id ? `<@${options.reviewer.id}>` : 'A reviewer';
  const message = toErrorMessage(options.error);
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*AgentUse approval resume failed*\n${who} submitted \`${options.status}\`, but AgentUse could not resume session \`${options.sessionId}\`.`
      }
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Error*\n\`\`\`${truncate(message, 2500)}\`\`\``
      }
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: 'Check `agentuse sessions <session_id>` and the `agentuse serve` log for details.'
        }
      ]
    }
  ];
}

export class SlackApprovalSocket {
  private socket: SocketModeClient;
  private readonly web: WebClient;
  private readonly seenThreadComments = new Set<string>();
  // resumeTokens with an onDecision dispatch in flight. Buttons stay live until
  // Slack processes the message update, so a double-click or Approve-then-Reject
  // can fire onDecision twice; this dedupes before dispatch. Decided tokens stay
  // in so a later click is still ignored, so the set is capped FIFO instead.
  private readonly inFlightDecisions = new Set<string>();
  private lastSocketErrorMessage: string | null = null;
  private lastSocketErrorAt = 0;
  private suppressedSocketErrorCount = 0;
  private connected = false;
  private lastHealthyAt = Date.now();
  private restarting = false;
  private stopped = false;
  private healthTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * Build a socket with the Slack SDK loaded first. The constructor wires both
   * clients synchronously, so it cannot await the deferred import itself.
   */
  static async create(options: ConstructorParameters<typeof SlackApprovalSocket>[0]): Promise<SlackApprovalSocket> {
    await loadSlackSdk();
    return new SlackApprovalSocket(options);
  }

  constructor(private readonly options: {
    appToken: string;
    botToken: string;
    onDecision: (decision: SlackApprovalDecision) => Promise<void>;
    onThreadComment?: (comment: SlackApprovalThreadComment) => Promise<SlackApprovalThreadCommentResult>;
    onRunThreadComment?: (comment: SlackApprovalThreadComment) => Promise<SlackRunThreadCommentResult>;
    debug?: boolean;
  }) {
    this.web = new (loadedSlackSdk()).WebClient(options.botToken);
    this.socket = this.buildSocket();
  }

  /**
   * Create a fresh SocketModeClient and wire all listeners. Used by the
   * constructor and by the watchdog's `restart()` self-heal, so connection
   * recreation always re-registers handlers identically.
   */
  private buildSocket(): SocketModeClient {
    const socket = new (loadedSlackSdk()).SocketModeClient({
      appToken: this.options.appToken,
      serverPingTimeout: SLACK_SERVER_PING_TIMEOUT_MS,
      logger: new SlackSocketSdkLogger(this.options.debug === true),
    });
    socket.on('interactive', (event: any) => {
      void this.handleInteractive(event);
    });
    socket.on('message', (event: any) => {
      void this.handleMessageEvent(event);
    });
    socket.on('error', (error: Error) => {
      this.handleSocketError(error);
    });
    for (const ev of ['connecting', 'connected', 'reconnecting', 'disconnecting', 'disconnected', 'authenticated']) {
      socket.on(ev, () => this.handleLifecycle(ev));
    }
    return socket;
  }

  /**
   * Track connection state so the watchdog can detect a stuck socket.
   * Routine reconnect churn is normal for Socket Mode (Slack recycles
   * connections; the tightened serverPingTimeout reconnects eagerly), so
   * lifecycle transitions log at debug — the watchdog warns when the
   * connection is actually stuck.
   */
  private handleLifecycle(ev: string): void {
    if (ev === 'connected') {
      this.connected = true;
      this.lastHealthyAt = Date.now();
    } else {
      this.connected = false;
    }
    logger.debug(`Slack socket lifecycle: ${ev}`);
  }

  async start(): Promise<void> {
    await this.socket.start();
    this.startWatchdog();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    this.flushSuppressedSocketErrors();
    try {
      await this.socket.disconnect();
    } finally {
      this.flushSuppressedSocketErrors();
    }
  }

  private startWatchdog(): void {
    if (this.healthTimer) return;
    this.healthTimer = setInterval(() => {
      void this.checkHealth();
    }, SLACK_HEALTH_CHECK_MS);
    this.healthTimer.unref?.();
  }

  /**
   * Backstop for when the SDK's internal auto-reconnect gets stuck: if the
   * socket has been down beyond the stale threshold, recreate it. This keeps
   * retrying on every tick while down (never exits the process), so it recovers
   * on its own whenever connectivity returns, regardless of how serve is run.
   */
  private async checkHealth(): Promise<void> {
    if (this.stopped || this.connected || this.restarting) return;
    const downMs = Date.now() - this.lastHealthyAt;
    if (downMs < SLACK_STALE_RECONNECT_MS) return;

    logger.warn(`Slack socket down ${Math.round(downMs / 1000)}s; recreating connection`);
    await this.restart();
  }

  /** Tear down the current socket and start a fresh one (self-heal). */
  private async restart(): Promise<void> {
    if (this.restarting || this.stopped) return;
    this.restarting = true;
    // Give the freshly built socket a full health window to emit `connected`
    // before the watchdog can consider it stale again; otherwise checkHealth
    // re-fires restart on every tick until the new socket finishes connecting.
    this.lastHealthyAt = Date.now();
    try {
      let disconnectCap: ReturnType<typeof setTimeout> | undefined;
      try {
        // A wedged/zombie socket's disconnect() waits on the peer's close frame
        // and can block ~30s (the ws library's internal close timeout); cap it so
        // a dead connection can't stall the recreate.
        await Promise.race([
          this.socket.disconnect(),
          new Promise<void>((resolve) => {
            disconnectCap = setTimeout(resolve, SLACK_RESTART_DISCONNECT_MS);
            disconnectCap.unref?.();
          }),
        ]);
      } catch {
        // best-effort teardown of the wedged socket
      } finally {
        clearTimeout(disconnectCap);
      }
      // stop() may have landed during the teardown. It has already
      // disconnected the old socket and returned; a replacement built now
      // would take decisions and comments after shutdown and lose them.
      if (this.stopped) return;
      // Detach handlers from the old socket before replacing it. If disconnect()
      // exceeded its cap and the socket lingers, its still-bound listeners keep
      // firing handleLifecycle (spurious watchdog restarts) and can deliver
      // interactive/message events a second time (double decision/comment).
      try {
        this.socket.removeAllListeners();
      } catch {
        // best-effort
      }
      this.socket = this.buildSocket();
      await this.socket.start();
      // stop() during start() disconnected this socket, but start() can still
      // finish connecting after that. Do not leave a stopped bridge listening.
      if (this.stopped) await this.socket.disconnect();
    } catch (err) {
      logger.warn(`Slack approval socket recreate failed: ${(err as Error).message}`);
    } finally {
      this.restarting = false;
    }
  }

  private handleSocketError(error: Error): void {
    const message = error.message || String(error);
    const now = Date.now();
    if (
      this.lastSocketErrorMessage === message &&
      now - this.lastSocketErrorAt < SLACK_SOCKET_ERROR_DEDUPE_MS
    ) {
      this.lastSocketErrorAt = now;
      this.suppressedSocketErrorCount += 1;
      return;
    }

    this.flushSuppressedSocketErrors();
    logger.warn(`Slack approval socket error: ${message}`);
    this.lastSocketErrorMessage = message;
    this.lastSocketErrorAt = now;
  }

  private flushSuppressedSocketErrors(): void {
    if (!this.lastSocketErrorMessage || this.suppressedSocketErrorCount === 0) {
      return;
    }

    const suffix = this.suppressedSocketErrorCount === 1 ? '' : 's';
    logger.warn(
      `Slack approval socket error repeated ${this.suppressedSocketErrorCount} more time${suffix}: ${this.lastSocketErrorMessage}`
    );
    this.suppressedSocketErrorCount = 0;
  }

  private async handleInteractive(event: any): Promise<void> {
    const ack = typeof event?.ack === 'function' ? event.ack : async () => undefined;
    const body = event?.body;
    const ackSafely = async () => {
      try {
        await ack();
      } catch (err) {
        logger.warn(`Slack approval ack failed: ${(err as Error).message}`);
      }
    };

    if (body?.type === 'block_actions') {
      void this.handleBlockAction(body).catch((err) => {
        logger.warn(`Slack approval block action failed: ${(err as Error).message}`);
      });
    }

    await ackSafely();
  }

  private async handleMessageEvent(envelope: any): Promise<void> {
    const ack = typeof envelope?.ack === 'function' ? envelope.ack : async () => undefined;
    try {
      await ack();
    } catch (err) {
      logger.warn(`Slack approval message ack failed: ${(err as Error).message}`);
    }

    const rawEvent = envelope?.event && typeof envelope.event === 'object'
      ? envelope.event
      : envelope;
    const event = await this.normalizeThreadReplyEvent(rawEvent);
    const channel = event.channel;
    const threadTs = event.threadTs;
    const messageTs = event.messageTs;
    const text = event.text.trim();

    if (!this.options.onThreadComment && !this.options.onRunThreadComment) return;
    if (!channel || !threadTs || !messageTs || !text) return;
    if (messageTs === threadTs) return;
    if (event.botId) return;
    const commentKey = `${channel}:${messageTs}`;
    if (this.seenThreadComments.has(commentKey)) return;
    this.rememberThreadComment(commentKey);

    // If this line never appears when someone replies in an approval thread,
    // the Slack app is missing the message.channels (or message.groups) event
    // subscription — see docs/guides/channels.mdx.
    logger.debug(`Slack thread reply received (channel ${channel}, thread ${threadTs})`);

    const comment: SlackApprovalThreadComment = {
      channel,
      threadTs,
      messageTs,
      text,
      ...(event.userId && { userId: event.userId }),
      ...(event.username && { username: event.username }),
      ...(event.teamId && { teamId: event.teamId })
    };

    const reviewer = {
      ...(comment.userId && { id: comment.userId }),
      ...(comment.username && { username: comment.username }),
      ...(comment.teamId && { teamId: comment.teamId })
    };

    const handleResult = async (
      result: SlackApprovalThreadCommentResult | SlackRunThreadCommentResult,
      options: { text: string; blocks: any[] }
    ) => {
      if (!result.handled) return;

      void bestEffortSlackThreadStatus(this.web, channel, threadTs, 'is working...');
      void this.web.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text: options.text,
        blocks: options.blocks
      }).catch((err) => {
        logger.warn(`Slack thread comment acknowledgement failed: ${(err as Error).message}`);
      });

      await result.done;
      await bestEffortClearSlackThreadStatus(this.web, channel, threadTs);
    };

    const handleFailure = async (err: unknown, failureText: string) => {
      await bestEffortClearSlackThreadStatus(this.web, channel, threadTs);
      await this.web.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text: failureText,
        blocks: resumeFailedBlocks({
          status: 'comment',
          sessionId: 'unknown',
          error: err,
          reviewer
        })
      });
      logger.warn(`Slack thread comment failed: ${(err as Error).message}`);
    };

    const approvalCommentResult = this.options.onThreadComment
      ? this.options.onThreadComment(comment)
      : Promise.resolve({ handled: false });

    approvalCommentResult.then(async (result) => {
      if (result.handled) {
        await handleResult(result, {
          text: 'AgentUse approval comment received',
          blocks: resolvedBlocks('comment', reviewer, text)
        });
        return;
      }

      if (!this.options.onRunThreadComment) return;
      const runResult = await this.options.onRunThreadComment(comment);
      await handleResult(runResult, {
        text: 'AgentUse run follow-up received',
        blocks: [{
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*Follow-up received*\nAgentUse is continuing the session with this feedback.\n>${truncate(text, 1500)}`
          }
        }]
      });
    }).catch(async (err) => {
      await handleFailure(err, 'AgentUse thread comment failed');
    });
  }

  private async normalizeThreadReplyEvent(event: any): Promise<{
    channel?: string;
    threadTs?: string;
    messageTs?: string;
    text: string;
    userId?: string;
    username?: string;
    teamId?: string;
    botId?: string;
  }> {
    if (event?.subtype === 'message_replied') {
      const channel = typeof event.channel === 'string' ? event.channel : undefined;
      const root = event.message && typeof event.message === 'object' ? event.message : {};
      const threadTs = typeof root.thread_ts === 'string'
        ? root.thread_ts
        : typeof root.ts === 'string'
          ? root.ts
          : undefined;
      const latestReplyTs = typeof root.latest_reply === 'string'
        ? root.latest_reply
        : Array.isArray(root.replies)
          ? [...root.replies].reverse().find((reply: any) => typeof reply?.ts === 'string')?.ts
          : undefined;

      if (!channel || !threadTs || !latestReplyTs) {
        return { text: '' };
      }

      const reply = await this.fetchSlackThreadReply(channel, threadTs, latestReplyTs);
      if (!reply) {
        return { text: '' };
      }

      return {
        channel,
        threadTs,
        messageTs: typeof reply.ts === 'string' ? reply.ts : latestReplyTs,
        text: typeof reply.text === 'string' ? reply.text : '',
        ...(typeof reply.user === 'string' && { userId: reply.user }),
        ...(typeof reply.username === 'string' && { username: reply.username }),
        ...(typeof reply.team === 'string' && { teamId: reply.team }),
        ...(typeof reply.bot_id === 'string' && { botId: reply.bot_id })
      };
    }

    if (event?.subtype && event.subtype !== 'thread_broadcast') {
      return { text: '', ...(typeof event.bot_id === 'string' && { botId: event.bot_id }) };
    }

    return {
      ...(typeof event?.channel === 'string' && { channel: event.channel }),
      ...(typeof event?.thread_ts === 'string' && { threadTs: event.thread_ts }),
      ...(typeof event?.ts === 'string' && { messageTs: event.ts }),
      text: typeof event?.text === 'string' ? event.text : '',
      ...(typeof event?.user === 'string' && { userId: event.user }),
      ...(typeof event?.username === 'string' && { username: event.username }),
      ...(typeof event?.team === 'string' && { teamId: event.team }),
      ...(typeof event?.bot_id === 'string' && { botId: event.bot_id })
    };
  }

  private rememberThreadComment(key: string): void {
    this.seenThreadComments.add(key);
    if (this.seenThreadComments.size <= 500) return;
    const oldest = this.seenThreadComments.values().next().value;
    if (oldest) this.seenThreadComments.delete(oldest);
  }

  private rememberInFlightDecision(resumeToken: string): void {
    this.inFlightDecisions.add(resumeToken);
    if (this.inFlightDecisions.size <= 500) return;
    const oldest = this.inFlightDecisions.values().next().value;
    if (oldest) this.inFlightDecisions.delete(oldest);
  }

  private async fetchSlackThreadReply(channel: string, threadTs: string, replyTs: string): Promise<any | undefined> {
    try {
      const response = await this.web.conversations.replies({
        channel,
        ts: threadTs,
        oldest: replyTs,
        latest: replyTs,
        inclusive: true,
        limit: 1
      });
      return response.messages?.find((message: any) => message?.ts === replyTs) ?? response.messages?.[0];
    } catch (err) {
      logger.warn(`Slack thread reply lookup failed: ${(err as Error).message}`);
      return undefined;
    }
  }

  private async handleBlockAction(body: any): Promise<void> {
    const action = body?.actions?.[0];
    if (typeof action?.action_id !== 'string' || !action.action_id.startsWith(`${ACTION_ID_PREFIX}_`)) return;

    const value = parseActionValue(action.value);
    if (value.action === 'comment') {
      // Legacy Comment buttons (approval messages posted before the button was
      // removed). The old modal needed the click's trigger_id within ~3s, which
      // Socket Mode delivery can't guarantee, so point the reviewer at the
      // trigger-free path instead: replying in the approval thread.
      await this.postCommentHint(body, value).catch((err) => {
        logger.warn(`Slack comment hint failed: ${(err as Error).message}`);
      });
      return;
    }

    // Idempotency: ignore a repeat click for a decision already being resumed.
    if (value.resumeToken) {
      if (this.inFlightDecisions.has(value.resumeToken)) {
        logger.debug('Slack approval decision already in flight; ignoring duplicate click');
        return;
      }
      this.rememberInFlightDecision(value.resumeToken);
    }

    const reviewer = reviewerFromBody(body);
    const target = this.rootTarget(body, value);
    const rootUpdate = target
      ? this.updateRootMessage(target, {
        phase: 'resuming',
        decision: value.action,
        reviewer
      }).catch((err) => {
        logger.warn(`Slack approval status update failed: ${(err as Error).message}`);
      })
      : Promise.resolve();
    const actionUpdate = this.updateActionMessage(body, value.action, reviewer).catch((err) => {
      logger.warn(`Slack approval action message update failed: ${(err as Error).message}`);
    });

    const start = Date.now();
    void this.options.onDecision({
      sessionId: value.sessionId,
      ...(value.projectId && { projectId: value.projectId }),
      resumeToken: value.resumeToken,
      toolResult: {
        status: value.action,
        ...(Object.keys(reviewer).length > 0 && { reviewer })
      }
    }).then(async () => {
      await rootUpdate;
      if (target) {
        void bestEffortClearSlackThreadStatus(this.web, target.channel, target.ts);
        await this.updateRootMessage(target, {
          phase: 'completed',
          decision: value.action,
          reviewer,
          durationMs: Date.now() - start
        });
      }
    }).catch(async (err) => {
      // Failed resume: drop the in-flight guard so the reviewer can retry.
      if (value.resumeToken) this.inFlightDecisions.delete(value.resumeToken);
      await rootUpdate;
      if (target) {
        void bestEffortClearSlackThreadStatus(this.web, target.channel, target.ts);
        await this.updateRootMessage(target, {
          phase: 'failed',
          decision: value.action,
          reviewer,
          durationMs: Date.now() - start,
          error: err
        });
      }
      logger.warn(`Slack approval resume failed: ${(err as Error).message}`);
    });
    void actionUpdate;
  }

  /**
   * Response to a legacy Comment button click: tell the reviewer to reply in
   * the approval thread (handled by onThreadComment, no trigger_id involved).
   */
  private async postCommentHint(body: any, value: ReturnType<typeof parseActionValue>): Promise<void> {
    const target = this.rootTarget(body, value);
    if (!target) return;

    const userId = typeof body?.user?.id === 'string' ? body.user.id : undefined;
    const mention = userId ? `<@${userId}> ` : '';
    await this.web.chat.postMessage({
      channel: target.channel,
      thread_ts: target.ts,
      text: 'Reply in this thread with your comment.',
      blocks: [{
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `${mention}*Reply in this thread* with your comment and it will be applied to this approval.`
        }
      }]
    });
  }

  private rootTarget(body: any, value: ReturnType<typeof parseActionValue>): { channel: string; ts: string; prompt: string; sessionId: string; agentName?: string; approvalUrl?: string } | null {
    const channel = value.rootChannelId
      ?? (typeof body?.channel?.id === 'string' ? body.channel.id : undefined);
    const ts = value.rootMessageTs
      ?? (typeof body?.message?.thread_ts === 'string' ? body.message.thread_ts : undefined)
      ?? (typeof body?.message?.ts === 'string' ? body.message.ts : undefined);
    if (!channel || !ts) return null;
    return {
      channel,
      ts,
      prompt: value.prompt ?? 'Approval request',
      sessionId: value.sessionId,
      ...(value.agentName && { agentName: value.agentName }),
      ...(value.approvalUrl && { approvalUrl: value.approvalUrl })
    };
  }

  private async updateRootMessage(
    target: { channel: string; ts: string; prompt: string; sessionId: string; agentName?: string; approvalUrl?: string },
    options: {
      phase: 'resuming' | 'completed' | 'failed';
      decision: string;
      reviewer?: SlackApprovalDecision['toolResult']['reviewer'];
      durationMs?: number;
      error?: unknown;
    }
  ): Promise<void> {
    if (options.phase === 'resuming') {
      void bestEffortSlackThreadStatus(this.web, target.channel, target.ts, 'is working...');
    }
    await this.updateMessage(
      target.channel,
      target.ts,
      `AgentUse approval ${options.phase}`,
      buildStatusBlocks({
        phase: options.phase,
        prompt: target.prompt,
        sessionId: target.sessionId,
        ...(target.agentName && { agentName: target.agentName }),
        ...(target.approvalUrl && { approvalUrl: target.approvalUrl }),
        decision: options.decision,
        ...(options.reviewer && { reviewer: options.reviewer }),
        ...(options.durationMs !== undefined && { durationMs: options.durationMs }),
        ...(options.error !== undefined && { error: options.error })
      })
    );
  }

  private async updateActionMessage(body: any, status: string, reviewer?: SlackApprovalDecision['toolResult']['reviewer']): Promise<void> {
    const channel = typeof body?.channel?.id === 'string' ? body.channel.id : undefined;
    const ts = typeof body?.message?.ts === 'string' ? body.message.ts : undefined;
    if (!channel || !ts) return;

    await this.updateMessage(channel, ts, `AgentUse approval received: ${status}`, resolvedBlocks(status, reviewer));
  }

  private async updateMessage(channel: string, ts: string, text: string, blocks: any[]): Promise<void> {
    await updateSlackRootMessage(this.web, { channel, ts, text, blocks });
  }
}
