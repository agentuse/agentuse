import { contextBridge, ipcRenderer } from "electron";
import type { LinkPaneCommand, LinkPaneState } from "./link-pane";

contextBridge.exposeInMainWorld("agentuseLinkPane", Object.freeze({
  send: (command: LinkPaneCommand) => ipcRenderer.send("agentuse:link-pane:command", command),
  onState: (listener: (state: LinkPaneState) => void) => {
    ipcRenderer.on("agentuse:link-pane:state", (_event, state: LinkPaneState) => listener(state));
  },
  onFocusAddress: (listener: () => void) => {
    ipcRenderer.on("agentuse:link-pane:focus-address", () => listener());
  },
}));
