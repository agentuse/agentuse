import { useEffect, useRef, useState } from 'preact/hooks';
import type { ChangesetRecord } from '../../../../agents/changeset-types';
import { changesetHandoffPrompt } from '../../../../agents/changeset-handoff';
import { fetchCodingAgentClis, handOffChangeset, type CodingAgentCliOption } from '../lib/api';
import { writeClipboardText } from '../lib/clipboard';

const PREFERRED_CLI_KEY = 'agentuse:handoff-cli';

function readPreferredCli(): string | null {
  try {
    return localStorage.getItem(PREFERRED_CLI_KEY);
  } catch {
    return null;
  }
}

function writePreferredCli(id: string): void {
  try {
    localStorage.setItem(PREFERRED_CLI_KEY, id);
  } catch { /* remembering the pick is a convenience only */ }
}

/**
 * The reviser's escape hatch. It shows only when the reviser stopped because
 * the fix belongs outside the agent's own files, and offers the coding agent
 * programs this computer has. A dashboard opened from another device cannot
 * start a program here, so it offers the prompt to copy instead.
 */
export function CodingAgentHatch(props: { changeset: ChangesetRecord; onHandedOff?: () => void }) {
  const [clis, setClis] = useState<CodingAgentCliOption[]>([]);
  const [canLaunch, setCanLaunch] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(readPreferredCli);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: 'done' | 'error'; text: string } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchCodingAgentClis()
      .then((payload) => {
        if (cancelled) return;
        setClis(payload.clis);
        setCanLaunch(payload.canLaunch);
      })
      .catch(() => { /* not this computer, or an older daemon: copying still works */ });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (event: Event) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenuOpen(false); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const launchable = canLaunch ? clis : [];
  const selected = launchable.find((cli) => cli.id === selectedId) ?? launchable[0];

  const launch = async (cli: CodingAgentCliOption) => {
    setMenuOpen(false);
    setSelectedId(cli.id);
    writePreferredCli(cli.id);
    setBusy(true);
    setStatus(null);
    try {
      const opened = await handOffChangeset(props.changeset.projectId, props.changeset.sessionId, cli.id);
      setStatus({ tone: 'done', text: `Opened ${cli.name} in ${opened.terminal?.name ?? 'Terminal'} with what the reviser found. Nothing is left to accept here.` });
      props.onHandedOff?.();
    } catch (caught) {
      setStatus({ tone: 'error', text: (caught as Error).message || `Could not open ${cli.name}.` });
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    const ok = await writeClipboardText(changesetHandoffPrompt(props.changeset));
    setStatus(ok
      ? { tone: 'done', text: 'Prompt copied. Paste it into your coding agent.' }
      : { tone: 'error', text: 'Could not copy the prompt.' });
  };

  return (
    <div class="changeset-hatch">
      <span class="changeset-hatch-copy">
        <strong>I can't fix this here.</strong>
        <span>The fix belongs outside this agent's own files. Your coding agent can take it from here, starting with what I found.</span>
      </span>
      <div class="changeset-hatch-actions">
        {selected && (
          <div class="changeset-hatch-split" ref={menuRef}>
            <button type="button" class="draft-primary" disabled={busy} onClick={() => void launch(selected)}>
              {busy ? 'Opening…' : `Continue in ${selected.name}`}
            </button>
            {launchable.length > 1 && (
              <button
                type="button"
                class="draft-primary changeset-hatch-more"
                aria-label="Choose a coding agent"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                disabled={busy}
                onClick={() => setMenuOpen((open) => !open)}
              >▾</button>
            )}
            {menuOpen && (
              <div class="changeset-hatch-menu" role="menu">
                {launchable.map((cli) => (
                  <button key={cli.id} type="button" role="menuitem" onClick={() => void launch(cli)}>
                    Continue in {cli.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <button type="button" class={selected ? 'draft-secondary' : 'draft-primary'} onClick={() => void copy()}>
          {selected ? 'Copy prompt instead' : 'Copy prompt for your coding agent'}
        </button>
      </div>
      {status && <p class={`changeset-hatch-status is-${status.tone}`} role="status">{status.text}</p>}
    </div>
  );
}
