import type { ComponentChildren, ComponentProps } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { ArrowLeft, ChevronRight, PanelRight, Search, SlidersHorizontal } from 'lucide-preact';
import { openAgentPalette } from './agent-palette';
import { usePaneState, togglePane } from '../lib/pane';
import { useDeveloperDebug } from '../hooks/use-developer-debug';

/**
 * The card shell every page shares (issue: inbox-style redesign). A page is
 *   <PageHead>  title • subtitle, then search and the side-pane toggle
 *   <PageTabs>  the main action as an ink pill, then pill tabs with counts
 *   <PageWell>  the warm grey well that holds the page's cards
 * Pages keep their own content; these only give every page the same frame.
 */

const IS_APPLE = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform);

export type Tone = 'running' | 'waiting' | 'failed' | 'incomplete' | 'done' | 'quiet' | 'ok' | 'neutral';

const TONE_GLYPH: Record<Tone, string> = {
  running: '●',
  waiting: '◆',
  failed: '×',
  incomplete: '◌',
  done: '✓',
  quiet: '○',
  ok: '✓',
  neutral: '·',
};

export function toneGlyph(tone: Tone): string {
  return TONE_GLYPH[tone];
}

/**
 * The one drawn mark for a state, the same on every page: a half-filled ring
 * waits on you, a turning arc runs, a crossed ring failed, a dashed ring
 * stopped short, a ticked ring is done, a barred ring went quiet. Colour comes
 * from the tone; the word beside it (or `label`) names it.
 */
export function ToneIcon({ tone, label }: { tone: Tone; label?: string | undefined }) {
  return (
    <svg class={`tone-icon tone-${tone}`} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : 'true'}>
      {tone === 'running' ? (
        <>
          <circle cx="8" cy="8" r="6" opacity="0.3" />
          <path class="tone-icon-spin" d="M8 2a6 6 0 0 1 6 6" />
        </>
      ) : tone === 'incomplete' ? (
        <circle cx="8" cy="8" r="6" stroke-dasharray="2.6 2.6" />
      ) : (
        <>
          <circle cx="8" cy="8" r="6" />
          {tone === 'waiting' && <path d="M8 2a6 6 0 0 1 0 12Z" fill="currentColor" stroke="none" />}
          {tone === 'failed' && <path d="m5.8 5.8 4.4 4.4M10.2 5.8l-4.4 4.4" />}
          {(tone === 'done' || tone === 'ok') && <path d="m5.5 8.2 1.8 1.8 3.3-3.6" />}
          {tone === 'quiet' && <path d="M5.5 8h5" />}
        </>
      )}
    </svg>
  );
}

export interface PageHeadProps {
  title: ComponentChildren;
  subtitle?: ComponentChildren | undefined;
  /** A back arrow before the title: a link, or a handler. */
  backHref?: string | undefined;
  onBack?: ((event: MouseEvent) => void) | undefined;
  backLabel?: string | undefined;
  /** An agent's initials tile before the title. */
  avatar?: string | undefined;
  /** Shown right after the title row's text, before the actions (a status pill). */
  status?: ComponentChildren | undefined;
  /** Buttons on the right, before search and the pane toggle. */
  actions?: ComponentChildren | undefined;
  /** The search box opening the ⌘K palette. Detail pages leave it out. */
  search?: boolean | undefined;
  class?: string | undefined;
}

export function PageHead({ title, subtitle, backHref, onBack, backLabel = 'Back', avatar, status, actions, search = true, class: extra }: PageHeadProps) {
  return (
    <header class={`page-head${extra ? ` ${extra}` : ''}`}>
      {backHref ? (
        <a class="page-head-back" href={backHref} aria-label={backLabel} title={backLabel} {...(onBack ? { onClick: onBack } : {})}><ArrowLeft aria-hidden="true" strokeWidth={1.8} /></a>
      ) : onBack ? (
        <button type="button" class="page-head-back" aria-label={backLabel} title={backLabel} onClick={onBack}><ArrowLeft aria-hidden="true" strokeWidth={1.8} /></button>
      ) : null}
      {avatar && <AgentAvatar name={avatar} size="lg" />}
      <h1 class="page-head-title">
        <span class="page-head-name">{title}</span>
        {subtitle !== undefined && subtitle !== null && subtitle !== false && (
          <span class="page-head-meta">
            <span class="page-head-dot" aria-hidden="true">•</span>
            <span class="page-head-sub">{subtitle}</span>
          </span>
        )}
      </h1>
      <div class="page-head-end">
        {status}
        {actions}
        {search && <SearchBox />}
        {!isDesktopApp() && <PaneToggle />}
      </div>
    </header>
  );
}

export function SearchBox() {
  return (
    <button type="button" class="page-search" aria-label="Search agents and runs" aria-keyshortcuts="Meta+K Control+K" onClick={() => openAgentPalette()}>
      <Search aria-hidden="true" strokeWidth={1.8} />
      <span class="page-search-label">Search agents and runs</span>
      <kbd>{IS_APPLE ? '⌘' : 'Ctrl '}K</kbd>
    </button>
  );
}

/** The Mac app draws the pane toggle in its title strip instead of each page head. */
function isDesktopApp(): boolean {
  return typeof window !== 'undefined' && Boolean(window.agentuseDesktop);
}

/** Shows or hides the side pane. Hidden when there is no pane to show. */
export function PaneToggle({ class: extra = 'page-icon-button' }: { class?: string | undefined } = {}) {
  const pane = usePaneState();
  if (!pane.available) return null;
  const label = pane.open ? 'Hide side pane' : 'Show side pane';
  return (
    <button
      type="button"
      class={`${extra} page-pane-toggle${pane.open ? ' is-on' : ''}`}
      aria-label={label}
      aria-pressed={pane.open}
      title={IS_APPLE ? `${label} (⇧⌘B)` : label}
      onClick={togglePane}
    ><PanelRight aria-hidden="true" strokeWidth={1.8} /></button>
  );
}

export interface PageTab {
  id: string;
  label: ComponentChildren;
  count?: number | string | undefined;
  tone?: Tone | undefined;
  /** A link tab (its own URL); otherwise onSelect is called. */
  href?: string | undefined;
  title?: string | undefined;
}

export interface PageTabsProps {
  /** The page's main action, drawn as the ink pill before the tabs. */
  cta?: ComponentChildren | undefined;
  tabs?: PageTab[] | undefined;
  active?: string | undefined;
  onSelect?: ((id: string) => void) | undefined;
  /** Controls on the far right (a period switch, a filter). */
  end?: ComponentChildren | undefined;
  label?: string | undefined;
  class?: string | undefined;
}

export function PageTabs({ cta, tabs = [], active, onSelect, end, label = 'Views', class: extra }: PageTabsProps) {
  return (
    <div class={`page-tabs${extra ? ` ${extra}` : ''}`}>
      {cta}
      {cta && tabs.length > 0 && <span class="page-tabs-sep" aria-hidden="true" />}
      {tabs.length > 0 && (
        <div class="page-tabs-list" role={onSelect ? 'tablist' : undefined} aria-label={label}>
          {tabs.map((tab) => {
            const on = tab.id === active;
            const body = (
              <>
                {tab.tone && tab.tone !== 'neutral' && <ToneIcon tone={tab.tone} />}
                <span class="page-tab-label">{tab.label}</span>
                {tab.count !== undefined && <span class="page-tab-count">{tab.count}</span>}
              </>
            );
            return tab.href ? (
              <a key={tab.id} class={`page-tab${on ? ' is-active' : ''}`} href={tab.href} title={tab.title} aria-current={on ? 'page' : undefined}>{body}</a>
            ) : (
              <button
                key={tab.id}
                type="button"
                role={onSelect ? 'tab' : undefined}
                aria-selected={onSelect ? on : undefined}
                class={`page-tab${on ? ' is-active' : ''}`}
                title={tab.title}
                onClick={() => onSelect?.(tab.id)}
              >{body}</button>
            );
          })}
        </div>
      )}
      {end && <div class="page-tabs-end">{end}</div>}
    </div>
  );
}

/**
 * A page's secondary filters. A phone folds them behind one Filters button
 * that opens them as a sheet from the bottom. Wide screens show them inline, as
 * if this wrapper were not there, unless `popover` folds them behind the same
 * button there too. Search stays outside, always visible.
 */
export function FilterSheet({ count = 0, children, class: extra, popover = false }: {
  count?: number | undefined;
  children: ComponentChildren;
  class?: string | undefined;
  /** Wide screens fold the filters behind the same button too, as a small panel under it. */
  popover?: boolean | undefined;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  return (
    <div class={`filter-sheet${popover ? ' is-popover' : ''}${open ? ' is-open' : ''}${extra ? ` ${extra}` : ''}`}>
      <button type="button" class="filter-sheet-toggle" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((was) => !was)}>
        <SlidersHorizontal aria-hidden="true" strokeWidth={1.8} />
        Filters
        {count > 0 && <span class="filter-sheet-count" aria-label={`${count} on`}>{count}</span>}
      </button>
      <button type="button" class="filter-sheet-scrim" aria-label="Close filters" tabIndex={-1} onClick={() => setOpen(false)} />
      <div class="filter-sheet-body" role={open ? 'dialog' : undefined} aria-modal={open ? 'true' : undefined} aria-label="Filters">
        <div class="filter-sheet-head">
          <h2 class="filter-sheet-title">Filters</h2>
          <button type="button" class="filter-sheet-done" onClick={() => setOpen(false)}>Done</button>
        </div>
        <div class="filter-sheet-fields">{children}</div>
      </div>
    </div>
  );
}

/** A small heading over a list on a phone screen (Waiting on you, Browse). */
export function ListLabel({ children, count }: { children: ComponentChildren; count?: number | undefined }) {
  return (
    <h2 class="section-label">
      <span>{children}</span>
      {count !== undefined && <span class="section-label-count">{count.toLocaleString()}</span>}
    </h2>
  );
}

/** One line of a phone list: a status mark, a title, a quiet second line, a
 *  number or time on the right, and a chevron when it opens something. */
export function LinkRow(props: {
  href?: string | undefined;
  onClick?: (() => void) | undefined;
  tone?: Tone | undefined;
  title: ComponentChildren;
  sub?: ComponentChildren;
  end?: ComponentChildren;
  /** Let the title run to two lines (an approval's question). */
  wrap?: boolean | undefined;
}) {
  const body = (
    <>
      {props.tone && <ToneIcon tone={props.tone} />}
      <span class="link-row-body">
        <span class={`link-row-title${props.wrap ? ' is-wrap' : ''}`}>{props.title}</span>
        {props.sub && <span class="link-row-sub">{props.sub}</span>}
      </span>
      {props.end !== undefined && props.end !== null && <span class="link-row-end">{props.end}</span>}
      <ChevronRight class="link-row-chev" aria-hidden="true" strokeWidth={1.7} />
    </>
  );
  return props.href
    ? <a class="link-row" href={props.href} onClick={props.onClick}>{body}</a>
    : <button type="button" class="link-row" onClick={props.onClick}>{body}</button>;
}

export function RowList({ children, class: extra }: { children: ComponentChildren; class?: string | undefined }) {
  return <div class={`row-list${extra ? ` ${extra}` : ''}`}>{children}</div>;
}

/** The ink pill for a page's one main action (New run, New agent). */
export function CtaButton({ icon, children, ...rest }: { icon?: ComponentChildren } & ComponentProps<'button'>) {
  return (
    <button type="button" {...rest} class={`btn-cta${rest.class ? ` ${rest.class}` : ''}`}>
      {icon}
      {children}
    </button>
  );
}

export function PageWell({ children, class: extra, layout }: { children: ComponentChildren; class?: string | undefined; layout?: 'single' | 'split' | 'aside' | 'narrow' | undefined }) {
  return <main class={`page-well${layout ? ` well-${layout}` : ''}${extra ? ` ${extra}` : ''}`}>{children}</main>;
}

export interface CardProps {
  title?: ComponentChildren | undefined;
  count?: ComponentChildren | undefined;
  /** Right side of the card head (a note, a filter, a link). */
  meta?: ComponentChildren | undefined;
  children?: ComponentChildren;
  class?: string | undefined;
  as?: 'section' | 'div' | 'article' | undefined;
  id?: string | undefined;
}

export function Card({ title, count, meta, children, class: extra, as = 'section', id }: CardProps) {
  const Tag = as;
  return (
    <Tag class={`ui-card${extra ? ` ${extra}` : ''}`} id={id}>
      {(title !== undefined || meta !== undefined) && (
        <header class="ui-card-head">
          {title !== undefined && <h2 class="ui-card-title">{title}{count !== undefined && <span class="ui-card-count">{count}</span>}</h2>}
          {meta !== undefined && <div class="ui-card-meta">{meta}</div>}
        </header>
      )}
      {children}
    </Tag>
  );
}

/** A pill naming a state with its word and glyph, never colour alone. */
export function StatusPill({ tone, children, title }: { tone: Tone; children: ComponentChildren; title?: string | undefined }) {
  return (
    <span class={`status-pill tone-${tone}`} title={title}>
      <ToneIcon tone={tone} />
      <span class="status-pill-label">{children}</span>
    </span>
  );
}

const AVATAR_TINTS = 6;

export function avatarInitials(name: string): string {
  const words = name.replace(/\.agentuse$/, '').split(/[\s_\-/.]+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) return words[0].slice(0, 2).replace(/^./, (c) => c.toUpperCase());
  return (words[0][0] + words[1][0]).toUpperCase();
}

export function avatarTint(name: string): number {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % AVATAR_TINTS;
}

/** An agent's (or group's) initials tile, tinted by name so it stays stable. */
export function AgentAvatar({ name, size = 'md' }: { name: string; size?: 'sm' | 'md' | 'lg' | undefined }) {
  return <span class={`agent-avatar size-${size} tint-${avatarTint(name)}`} aria-hidden="true">{avatarInitials(name)}</span>;
}

/** Recent runs as small bars, oldest first: quiet when done, colour when not. */
export function RunBars({ runs, label }: { runs: Tone[]; label?: string | undefined }) {
  if (runs.length === 0) return null;
  return (
    <span class="run-bars" role="img" aria-label={label ?? `Last ${runs.length} runs`}>
      {runs.map((tone, index) => <i key={index} class={`tone-${tone}`} />)}
    </span>
  );
}

/** Label / value pairs, as in a run's "This run" card. */
export function FactList({ items }: { items: Array<{ label: ComponentChildren; value: ComponentChildren; mono?: boolean | undefined }> }) {
  return (
    <dl class="fact-list">
      {items.map((item, index) => (
        <div key={index} class="fact-list-row">
          <dt>{item.label}</dt>
          <dd class={item.mono ? 'mono' : undefined}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Shown only with Settings > Developer on: model names, tokens and cost. */
export function DeveloperOnly({ children }: { children: ComponentChildren }) {
  const { showDeveloperDebug } = useDeveloperDebug();
  return showDeveloperDebug ? <>{children}</> : null;
}
