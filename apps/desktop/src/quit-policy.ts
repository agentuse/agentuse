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
}

const CLOSE_WINDOW_HINT = "To close only the window, press Command+W.";

/**
 * What to ask before quitting, or undefined to just quit. The app asks when
 * quitting stops work: the agents a server it runs is running, or a Claude
 * chat in a tab that is in the middle of a task. A Claude chat waiting for
 * the next message loses nothing, since it comes back from the run.
 */
export function quitWarning(state: { ownsServer: boolean; busyClaudeChats: number }): QuitWarning | undefined {
  const claude = state.busyClaudeChats > 0;
  if (!state.ownsServer && !claude) return undefined;
  const chats = state.busyClaudeChats === 1 ? "A Claude chat is" : `${state.busyClaudeChats} Claude chats are`;
  const claudeDetail = `${chats} still working, and quitting stops ${state.busyClaudeChats === 1 ? "it" : "them"} mid-task. The chat is saved, so you can pick it up again from its run. To keep it going, wait until it finishes, or move it to Terminal with the button at the top right of its tab.`;
  const serverDetail = "This app is what runs your agents on this Mac. Scheduled runs and approvals stop until you open AgentUse again. Work in progress gets time to finish.";
  if (state.ownsServer && claude) {
    return { message: "Quit AgentUse? Your agents and Claude will stop.", detail: `${serverDetail}\n\n${claudeDetail}\n\n${CLOSE_WINDOW_HINT}` };
  }
  if (claude) return { message: "Quit AgentUse? Claude is still working.", detail: `${claudeDetail}\n\n${CLOSE_WINDOW_HINT}` };
  return { message: "Quit AgentUse? Your agents will stop.", detail: `${serverDetail}\n\n${CLOSE_WINDOW_HINT}` };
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
