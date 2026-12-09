/**
 * A message a coding agent (Claude Code, Codex) sends to a run through the
 * AgentUse MCP tools. It is never the reviewer's own words: it can only
 * comment or follow up, never approve, reject or pick an option; the gate
 * judge still checks the redo it asks for; and it is never saved as a
 * learning from the reviewer.
 */
export const CHAT_MESSAGE_SOURCE = 'chat';
export const CHAT_MESSAGE_MAX_CHARS = 12_000;
const SENDER_MAX_CHARS = 60;

export function chatSenderName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim().slice(0, SENDER_MAX_CHARS) : '';
  return name || 'A coding agent';
}

/** The follow-up an ended run gets, labelled so the agent never takes it for the reviewer. */
export function chatFollowUpPrompt(sender: string, message: string): string {
  return `Message from ${sender}, a coding agent working with the reviewer. These are not the reviewer's own words.\n\n${message}`;
}

/** Whether a resolved gate's output is a coding agent's message rather than a person's decision. */
export function isChatGateMessage(output: unknown): boolean {
  return typeof output === 'object' && output !== null
    && (output as Record<string, unknown>).source === CHAT_MESSAGE_SOURCE;
}
