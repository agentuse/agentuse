import { describe, expect, it } from "bun:test";
import { createDesktopQuitPolicy, deferDesktopQuitAfterDrain, quitWarning, shouldWarnBeforeFullQuit } from "./quit-policy";

describe("desktop quit policy", () => {
  it("keeps Dock and application-menu quit requests in the background", () => {
    const policy = createDesktopQuitPolicy();
    expect(policy.shouldTerminate()).toBe(false);
  });

  it("terminates only after the menu-bar Quit command opts in", () => {
    const policy = createDesktopQuitPolicy();
    policy.requestFullQuit();
    expect(policy.shouldTerminate()).toBe(true);
  });

  it("identifies a native updater quit so Electron must not prevent it", () => {
    const policy = createDesktopQuitPolicy();
    policy.requestNativeUpdaterQuit();
    expect(policy.shouldTerminate()).toBe(true);
    expect(policy.isNativeUpdaterQuit()).toBe(true);
  });

  it("warns only while a server owned by the app is still running", () => {
    expect(shouldWarnBeforeFullQuit(undefined)).toBe(false);
    expect(shouldWarnBeforeFullQuit({ exitCode: 0, killed: false })).toBe(false);
    expect(shouldWarnBeforeFullQuit({ exitCode: null, killed: true })).toBe(false);
    expect(shouldWarnBeforeFullQuit({ exitCode: null, killed: false })).toBe(true);
  });

  it("defers the final quit until the prevented before-quit event can unwind", async () => {
    const actions: string[] = [];
    let deferredQuit: (() => void) | undefined;

    await deferDesktopQuitAfterDrain(
      async () => { actions.push("drain"); },
      () => { actions.push("quit"); },
      (callback) => {
        actions.push("defer");
        deferredQuit = callback;
      },
    );

    expect(actions).toEqual(["drain", "defer"]);
    deferredQuit?.();
    expect(actions).toEqual(["drain", "defer", "quit"]);
  });
});

describe("quitWarning", () => {
  it("just quits when nothing would stop", () => {
    expect(quitWarning({ ownsServer: false, busyChats: [] })).toBeUndefined();
  });

  it("asks before stopping a Claude chat mid-task, and says how to keep it", () => {
    const warning = quitWarning({ ownsServer: false, busyChats: ["Claude"] });
    expect(warning?.message).toBe("Quit AgentUse? Claude is still working.");
    expect(warning?.detail).toContain("A Claude chat is still working");
    expect(warning?.detail).toContain("move it to Terminal");
    expect(quitWarning({ ownsServer: false, busyChats: ["Claude", "Claude"] })?.detail).toContain("2 Claude chats are still working");
  });

  it("names the coding agent that is working, or all of them together", () => {
    expect(quitWarning({ ownsServer: false, busyChats: ["Codex"] })?.message).toBe("Quit AgentUse? Codex is still working.");
    const mixed = quitWarning({ ownsServer: false, busyChats: ["Codex", "Pi"] });
    expect(mixed?.message).toBe("Quit AgentUse? Your coding agents are still working.");
    expect(mixed?.detail).toContain("2 coding agent chats are still working");
  });

  it("names both when the app also runs the agents", () => {
    expect(quitWarning({ ownsServer: true, busyChats: [] })?.message).toBe("Quit AgentUse? Your agents will stop.");
    const both = quitWarning({ ownsServer: true, busyChats: ["Claude"] });
    expect(both?.detail).toContain("use the red button");
    expect(both?.stops).toContain("Scheduled runs and approvals stop");
    expect(both?.stops).toContain("A Claude chat is still working");
    expect(both?.stops).not.toContain("red button");
    expect(quitWarning({ ownsServer: true, busyChats: ["Claude"] })?.message).toBe("Quit AgentUse? Your agents and Claude will stop.");
    expect(quitWarning({ ownsServer: true, busyChats: ["Pi"] })?.message).toBe("Quit AgentUse? Your agents and Pi will stop.");
  });
});
