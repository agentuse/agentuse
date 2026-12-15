import { WTerm } from "@wterm/dom";
import { GhosttyCore } from "@wterm/ghostty";
import wasmBytes from "@wterm/ghostty/ghostty-vt.wasm";
import { urlAtClick } from "./terminal-links";

interface TerminalBridge {
  start(cols: number, rows: number): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  setTitle(title: string): void;
  openLink(url: string): void;
  onOutput(listener: (data: string) => void): void;
  onExit(listener: (program: string) => void): void;
}

declare global {
  interface Window {
    agentuseTerminal: TerminalBridge;
  }
}

const bridge = window.agentuseTerminal;
const element = document.getElementById("terminal") as HTMLElement;
const ended = document.getElementById("ended") as HTMLElement;

type ThemeChoice = "system" | "light" | "dark";
const THEME_KEY = "agentuse:terminal-theme";
const THEME_LABELS: Record<ThemeChoice, string> = { system: "Theme: System", light: "Theme: Light", dark: "Theme: Dark" };
const NEXT_THEME: Record<ThemeChoice, ThemeChoice> = { system: "light", light: "dark", dark: "system" };
const themeButton = document.getElementById("theme") as HTMLButtonElement;

function savedTheme(): ThemeChoice {
  const value = localStorage.getItem(THEME_KEY);
  return value === "light" || value === "dark" ? value : "system";
}

function applyTheme(choice: ThemeChoice): void {
  if (choice === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = choice;
  themeButton.textContent = THEME_LABELS[choice];
  themeButton.title = `${THEME_LABELS[choice]}. Click to change.`;
}

/**
 * While the program takes the mouse (Claude Code does), every wheel event
 * becomes one scroll step for it, and a trackpad sends dozens of small ones
 * per swipe. Add them up and pass one on per row of movement, as other
 * terminals do. Shift+wheel and plain scrollback are left alone.
 */
function paceWheel(term: WTerm): void {
  let pending = 0;
  let last = 0;
  element.addEventListener("wheel", (event) => {
    if (event.shiftKey || !(term.bridge?.mouseTracking?.() ?? 0)) return;
    const rowHeight = element.clientHeight / Math.max(1, term.rows) || 18;
    const delta = event.deltaMode === 1 ? event.deltaY * rowHeight : event.deltaMode === 2 ? event.deltaY * element.clientHeight : event.deltaY;
    if (event.timeStamp - last > 250 || Math.sign(delta) !== Math.sign(pending)) pending = 0;
    last = event.timeStamp;
    pending += delta;
    if (Math.abs(pending) < rowHeight) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    pending -= Math.sign(pending) * rowHeight;
  }, { capture: true, passive: false });
}

/** The wterm internals that map a click to a cell. Not in its typings. */
interface WTermCells {
  renderer?: { positionAt(target: Element, clientX: number, charWidth: number): { row: number; col: number } | null };
  _charWidth: number;
}

/**
 * Cmd+click opens a web address, as in other terminals. Claude prints plain
 * addresses, so read the clicked line and take the one under the pointer.
 * A link the program marked itself opens through the window-open handler.
 */
function openLinksOnCmdClick(term: WTerm): void {
  element.addEventListener("click", (event) => {
    if (!event.metaKey || !(event.target instanceof Element) || event.target.closest(".term-link")) return;
    const cells = term as unknown as WTermCells;
    const row = event.target.closest(".term-row");
    const position = row && cells.renderer?.positionAt(row, event.clientX, cells._charWidth);
    if (!row || !position || !term.selectLine(position.row)) return;
    const line = term.getSelectionText() ?? "";
    term.clearSelection();
    const url = urlAtClick(line.replace(/\n/g, ""), row.textContent ?? "", position.col);
    if (!url) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    bridge.openLink(url);
  }, { capture: true });
}

function themeColors(): { foregroundColor: string; backgroundColor: string } {
  const style = getComputedStyle(element);
  return {
    foregroundColor: style.getPropertyValue("--term-fg").trim(),
    backgroundColor: style.getPropertyValue("--term-bg").trim(),
  };
}

async function start(): Promise<void> {
  let theme = savedTheme();
  applyTheme(theme);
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
  paceWheel(term);
  openLinksOnCmdClick(term);
  themeButton.addEventListener("click", () => {
    theme = NEXT_THEME[theme];
    localStorage.setItem(THEME_KEY, theme);
    applyTheme(theme);
    term.setThemeColors(null);
    element.focus();
  });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => term.setThemeColors(null));
  bridge.onOutput((data) => term.write(data));
  bridge.onExit((program) => {
    ended.textContent = `${program} stopped. Close this tab, then open ${program} again from the run to pick the chat back up.`;
    ended.hidden = false;
  });
  bridge.start(term.cols, term.rows);
  element.focus();
}

void start().catch((error: unknown) => {
  ended.hidden = false;
  ended.textContent = `The terminal could not start: ${error instanceof Error ? error.message : String(error)}`;
});
