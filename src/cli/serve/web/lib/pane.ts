import { useEffect, useState } from 'preact/hooks';

/**
 * The side pane beside the main card: the Mac app's browser pane (browser
 * tabs, the reviser, Claude), or the reviser drawer in a browser. The shell
 * owns it; a page header only shows the toggle, so the two talk through this
 * small store instead of props through every route.
 */
export interface PaneState {
  /** A pane exists to show or hide right now. */
  available: boolean;
  open: boolean;
}

const TOGGLE_EVENT = 'agentuse:toggle-pane';
let state: PaneState = { available: false, open: false };
const listeners = new Set<(next: PaneState) => void>();

export function setPaneState(next: PaneState): void {
  if (next.available === state.available && next.open === state.open) return;
  state = next;
  for (const listener of listeners) listener(state);
}

export function paneAvailable(): boolean {
  return state.available;
}

export function usePaneState(): PaneState {
  const [current, setCurrent] = useState(state);
  useEffect(() => {
    setCurrent(state);
    listeners.add(setCurrent);
    return () => { listeners.delete(setCurrent); };
  }, []);
  return current;
}

export function togglePane(): void {
  window.dispatchEvent(new Event(TOGGLE_EVENT));
}

export function onPaneToggle(listener: () => void): () => void {
  window.addEventListener(TOGGLE_EVENT, listener);
  return () => window.removeEventListener(TOGGLE_EVENT, listener);
}
