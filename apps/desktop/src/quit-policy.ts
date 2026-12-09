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
