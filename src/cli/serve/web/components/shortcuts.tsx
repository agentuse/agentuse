import { useEffect, useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { Modal } from './modal';
import { GO_CHORD_MS, GO_KEYS, IS_APPLE, LIST_ROW_SELECTOR, goKeyFor, isTypingTarget, nextRowIndex, pageHasOwnListKeys } from '../lib/shortcuts';

function visibleRows(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(LIST_ROW_SELECTOR)).filter((row) => row.getClientRects().length > 0);
}

/**
 * The dashboard's single-key shortcuts and the dialog that lists them ("?").
 * Mounted once at the app root. Keys are ignored while typing, while any
 * dialog is open, and in the side panel, whose page is a guest of another.
 */
export function Shortcuts() {
  const location = useLocation();
  const [helpOpen, setHelpOpen] = useState(false);
  const goArmedAt = useRef(0);
  const routeRef = useRef(location.route);
  routeRef.current = location.route;

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('panel') === '1') return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTypingTarget(event.target) || document.querySelector('dialog[open], .palette')) return;

      const armed = goArmedAt.current > 0 && Date.now() - goArmedAt.current < GO_CHORD_MS;
      goArmedAt.current = 0;
      if (armed) {
        const go = goKeyFor(event.key);
        if (!go) return;
        // The second key of the chord belongs to the chord, not to the page
        // under it (Sessions copies with "c").
        event.preventDefault();
        event.stopImmediatePropagation();
        routeRef.current(go.href);
        return;
      }
      if (event.key === 'g') {
        goArmedAt.current = Date.now();
        return;
      }
      if (event.key === '?') {
        event.preventDefault();
        setHelpOpen(true);
        return;
      }
      if ((event.key === 'j' || event.key === 'k') && !pageHasOwnListKeys(window.location.pathname)) {
        const rows = visibleRows();
        const next = nextRowIndex(rows.indexOf(document.activeElement as HTMLElement), event.key === 'j' ? 1 : -1, rows.length);
        if (next === undefined) return;
        event.preventDefault();
        rows[next]!.focus({ preventScroll: true });
        rows[next]!.scrollIntoView({ block: 'nearest' });
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const mod = IS_APPLE ? '⌘' : 'Ctrl+';
  return (
    <Modal open={helpOpen} onClose={() => setHelpOpen(false)} title="Keyboard shortcuts" class="shortcuts-dialog">
      <div class="shortcuts-body">
        <section>
          <h3>Go to</h3>
          <dl>
            {GO_KEYS.map((entry) => (
              <div key={entry.key}><dt>{entry.label}</dt><dd><kbd>G</kbd><span>then</span><kbd>{entry.key.toUpperCase()}</kbd></dd></div>
            ))}
          </dl>
        </section>
        <section>
          <h3>Lists</h3>
          <dl>
            <div><dt>Next row</dt><dd><kbd>J</kbd></dd></div>
            <div><dt>Previous row</dt><dd><kbd>K</kbd></dd></div>
            <div><dt>Open the row</dt><dd><kbd>Enter</kbd></dd></div>
          </dl>
          <h3>Anywhere</h3>
          <dl>
            <div><dt>Search</dt><dd><kbd>{mod}K</kbd></dd></div>
            <div><dt>Show or hide the side menu</dt><dd><kbd>{mod}B</kbd></dd></div>
            <div><dt>This list</dt><dd><kbd>?</kbd></dd></div>
          </dl>
        </section>
      </div>
    </Modal>
  );
}
