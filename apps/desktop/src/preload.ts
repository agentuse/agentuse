import { contextBridge, ipcRenderer } from "electron";
import type { ProviderStatus } from "../../../src/auth/provider-status";

export interface DesktopNavigationState {
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface DesktopBrowserPaneState {
  available: boolean;
  visible: boolean;
}

export interface AgentUseDesktopContext {
  surface: "desktop";
  cliCommand: string;
  serveAlreadyRunning: true;
  getProviderStatus: () => Promise<ProviderStatus>;
  openSettings: () => Promise<void>;
  chooseProjectFolder: () => Promise<string | null>;
  getNavigationState: () => Promise<DesktopNavigationState>;
  goBack: () => Promise<void>;
  goForward: () => Promise<void>;
  onNavigationStateChange: (listener: (state: DesktopNavigationState) => void) => () => void;
  getBrowserPaneState: () => Promise<DesktopBrowserPaneState>;
  toggleBrowserPane: () => Promise<void>;
  onBrowserPaneStateChange: (listener: (state: DesktopBrowserPaneState) => void) => () => void;
  openPanel: (href: string) => Promise<void>;
  openInDashboard: (href: string) => Promise<void>;
  onOpenInDashboard: (listener: (href: string) => void) => () => void;
  openRunChat: (sessionId: string) => Promise<void>;
  runChatAgentName: () => Promise<string | null>;
}

/** Electron prefixes errors from the main process with the channel name; the page shows only the message. */
function rethrowPlain(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  throw new Error(message.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/u, ""));
}

const context = ipcRenderer.sendSync("agentuse:desktop-context") as Omit<AgentUseDesktopContext, "getProviderStatus" | "openSettings" | "chooseProjectFolder" | "getNavigationState" | "goBack" | "goForward" | "onNavigationStateChange" | "getBrowserPaneState" | "toggleBrowserPane" | "onBrowserPaneStateChange" | "openPanel" | "openInDashboard" | "onOpenInDashboard" | "openRunChat" | "runChatAgentName">;
contextBridge.exposeInMainWorld("agentuseDesktop", Object.freeze({
  ...context,
  getProviderStatus: () => ipcRenderer.invoke("agentuse:desktop:get-provider-status") as Promise<ProviderStatus>,
  openSettings: () => ipcRenderer.invoke("agentuse:desktop:open-settings") as Promise<void>,
  chooseProjectFolder: () => ipcRenderer.invoke("agentuse:desktop:choose-project-folder") as Promise<string | null>,
  getNavigationState: () => ipcRenderer.invoke("agentuse:desktop:get-navigation-state") as Promise<DesktopNavigationState>,
  goBack: () => ipcRenderer.invoke("agentuse:desktop:go-back") as Promise<void>,
  goForward: () => ipcRenderer.invoke("agentuse:desktop:go-forward") as Promise<void>,
  onNavigationStateChange: (listener: (state: DesktopNavigationState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: DesktopNavigationState) => listener(state);
    ipcRenderer.on("agentuse:desktop:navigation-state", handler);
    return () => ipcRenderer.removeListener("agentuse:desktop:navigation-state", handler);
  },
  getBrowserPaneState: () => ipcRenderer.invoke("agentuse:desktop:get-browser-pane-state") as Promise<DesktopBrowserPaneState>,
  toggleBrowserPane: () => ipcRenderer.invoke("agentuse:desktop:toggle-browser-pane") as Promise<void>,
  onBrowserPaneStateChange: (listener: (state: DesktopBrowserPaneState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: DesktopBrowserPaneState) => listener(state);
    ipcRenderer.on("agentuse:desktop:browser-pane-state", handler);
    return () => ipcRenderer.removeListener("agentuse:desktop:browser-pane-state", handler);
  },
  openPanel: (href: string) => ipcRenderer.invoke("agentuse:desktop:open-panel", href) as Promise<void>,
  openInDashboard: (href: string) => ipcRenderer.invoke("agentuse:desktop:open-in-dashboard", href) as Promise<void>,
  openRunChat: (sessionId: string) => ipcRenderer.invoke("agentuse:desktop:open-run-chat", sessionId).catch(rethrowPlain) as Promise<void>,
  runChatAgentName: () => ipcRenderer.invoke("agentuse:desktop:run-chat-agent-name") as Promise<string | null>,
  onOpenInDashboard: (listener: (href: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, href: string) => listener(href);
    ipcRenderer.on("agentuse:desktop:open-in-dashboard", handler);
    return () => ipcRenderer.removeListener("agentuse:desktop:open-in-dashboard", handler);
  },
} satisfies AgentUseDesktopContext));
