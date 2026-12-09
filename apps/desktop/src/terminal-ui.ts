import { WTerm } from "@wterm/dom";
import { GhosttyCore } from "@wterm/ghostty";
import wasmBytes from "@wterm/ghostty/ghostty-vt.wasm";

interface TerminalBridge {
  start(cols: number, rows: number): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  setTitle(title: string): void;
  onOutput(listener: (data: string) => void): void;
  onExit(listener: (code: number) => void): void;
}

declare global {
  interface Window {
    agentuseTerminal: TerminalBridge;
  }
}

const bridge = window.agentuseTerminal;
const element = document.getElementById("terminal") as HTMLElement;
const ended = document.getElementById("ended") as HTMLElement;

function themeColors(): { foregroundColor: string; backgroundColor: string } {
  const style = getComputedStyle(element);
  return {
    foregroundColor: style.getPropertyValue("--term-fg").trim(),
    backgroundColor: style.getPropertyValue("--term-bg").trim(),
  };
}

async function start(): Promise<void> {
  const wasmPath = URL.createObjectURL(new Blob([wasmBytes], { type: "application/wasm" }));
  const core = await GhosttyCore.load({ wasmPath, scrollbackLines: 10_000, ...themeColors() });
  const term = new WTerm(element, {
    core,
    autoResize: true,
    onData: (data) => bridge.write(data),
    onResize: (cols, rows) => bridge.resize(cols, rows),
    onTitle: (title) => bridge.setTitle(title),
  });
  await term.init();
  bridge.onOutput((data) => term.write(data));
  bridge.onExit(() => {
    ended.hidden = false;
  });
  bridge.start(term.cols, term.rows);
  element.focus();
}

void start().catch((error: unknown) => {
  ended.hidden = false;
  ended.textContent = `The terminal could not start: ${error instanceof Error ? error.message : String(error)}`;
});
