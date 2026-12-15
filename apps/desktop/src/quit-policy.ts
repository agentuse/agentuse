export interface DesktopQuitPolicy {
  requestFullQuit(): void;
  requestNativeUpdaterQuit(): void;
  shouldTerminate(): boolean;
  isNativeUpdaterQuit(): boolean;
}

export interface OwnedServerState {
  exitCode: number | null;
  killed: boolean;
}

export function shouldWarnBeforeFullQuit(server: OwnedServerState | undefined): boolean {
  return Boolean(server && server.exitCode === null && !server.killed);
}

export interface QuitWarning {
  message: string;
  detail: string;
  /** What stops, without the quit dialog's own hint, for other prompts that end in a quit. */
  stops: string;
}

const CLOSE_WINDOW_HINT = "To close only the window, use the red button at the top left.";

/**
 * What to ask before quitting, or undefined to just quit. The app asks when
 * quitting stops work: the agents a server it runs is running, or a coding
 * agent chat in a tab that is in the middle of a task. A chat waiting for
 * the next message loses nothing, since it comes back from the run.
 * busyChats names the coding agent of each busy chat, like "Claude" or "Codex".
 */
export function quitWarning(state: { ownsServer: boolean; busyChats: string[] }): QuitWarning | undefined {
  const count = state.busyChats.length;
  if (!state.ownsServer && count === 0) return undefined;
  const names = [...new Set(state.busyChats)];
  const one = names.length === 1 ? names[0] : undefined;
  const chats = count === 1 ? `A ${one} chat is` : `${count} ${one ?? "coding agent"} chats are`;
  const chatDetail = `${chats} still working, and quitting stops ${count === 1 ? "it" : "them"} mid-task. The chat is saved, so you can pick it up again from its run. To let it finish, keep AgentUse open. After that you can quit, or move it to Terminal with the button at the top right of its tab.`;
  const serverDetail = "This app is what runs your agents on this Mac. Scheduled runs and approvals stop until you open AgentUse again. Work in progress gets time to finish.";
  if (state.ownsServer && count > 0) {
    return withHint(`Quit AgentUse? Your agents and ${one ?? "your coding agents"} will stop.`, `${serverDetail}\n\n${chatDetail}`);
  }
  if (count > 0) return withHint(one ? `Quit AgentUse? ${one} is still working.` : "Quit AgentUse? Your coding agents are still working.", chatDetail);
  return withHint("Quit AgentUse? Your agents will stop.", serverDetail);
}

function withHint(message: string, stops: string): QuitWarning {
  return { message, stops, detail: `${stops}\n\n${CLOSE_WINDOW_HINT}` };
}

export async function deferDesktopQuitAfterDrain(
  stopOwnedServer: () => Promise<void>,
  requestQuit: () => void,
  defer: (callback: () => void) => unknown = (callback) => setImmediate(callback),
): Promise<void> {
  try {
    await stopOwnedServer();
  } finally {
    // `before-quit` is prevented while the server drains. Even when there is
    // no owned server and the promise resolves immediately, wait until the
    // current event dispatch has unwound before asking Electron to quit again.
    defer(requestQuit);
  }
}

/**
 * macOS sends the same before-quit event for Dock Quit, Command+Q, and an
 * application-initiated quit. Termination stays opt-in so every quit goes
 * through one place first, which asks before stopping a server this app runs.
 */
export function createDesktopQuitPolicy(): DesktopQuitPolicy {
  let fullQuitRequested = false;
  let nativeUpdaterQuitRequested = false;
  return {
    requestFullQuit: () => { fullQuitRequested = true; },
    requestNativeUpdaterQuit: () => {
      fullQuitRequested = true;
      nativeUpdaterQuitRequested = true;
    },
    shouldTerminate: () => fullQuitRequested,
    isNativeUpdaterQuit: () => nativeUpdaterQuitRequested,
  };
}
