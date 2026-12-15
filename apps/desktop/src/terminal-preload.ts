import { contextBridge, ipcRenderer } from "electron";

/** The one bridge a terminal tab gets: its own coding agent's input and output, nothing else. */
contextBridge.exposeInMainWorld("agentuseTerminal", Object.freeze({
  start: (cols: number, rows: number) => ipcRenderer.send("agentuse:terminal:start", cols, rows),
  write: (data: string) => ipcRenderer.send("agentuse:terminal:input", data),
  resize: (cols: number, rows: number) => ipcRenderer.send("agentuse:terminal:resize", cols, rows),
  setTitle: (title: string) => ipcRenderer.send("agentuse:terminal:title", title),
  openLink: (url: string) => ipcRenderer.send("agentuse:terminal:open-link", url),
  onOutput: (listener: (data: string) => void) => {
    ipcRenderer.on("agentuse:terminal:output", (_event, data: string) => listener(data));
  },
  onExit: (listener: (program: string) => void) => {
    ipcRenderer.on("agentuse:terminal:exit", (_event, program: string) => listener(program));
  },
}));
