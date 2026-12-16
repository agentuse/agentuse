import { memo } from 'preact/compat';
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useSmoothText } from '../hooks/use-smooth-text';
import { useDeveloperDebug } from '../hooks/use-developer-debug';
import { useSessionTail } from '../hooks/use-session-tail';
import { useTailSlot } from '../hooks/use-tail-slot';
import type { ApprovalChange, ApprovalLogDetails, ApprovalLogEntry, ApprovalOption, ApprovalReference, LogSubagentEvent, LogSubagentSession, LogVerifySummary } from '../../types';
import { extractGateCandidates, fingerprintText } from '../../../../verify/candidates';
import { formatLogTime, gateDecisionText, isJsonLikeContent, logEntrySignature, storeItemPreview, storeItemTitle, valueAsRecord } from '../lib/format';
import type { StoreItem } from '../../../../store/types';
import { LogContent, InlineMarkdown } from './content';
import { AnswerBlocks } from './answer-blocks';
import { DEFAULT_ON_REJECT, ON_CHANGES, type GateOutcomes } from '../../../../shared/gate-outcomes';
import { useNow } from '../hooks/use-now';
import { CopyButton as ClipboardButton } from './copy-button';
import { daemonUrl } from '../lib/cloud';

interface StoreEvent {
  store?: string;
  itemId?: string;
  item?: StoreItem;
  href?: string;
}

function storeToolEvent(entry: ApprovalLogEntry, projectId?: string): StoreEvent | undefined {
  if (!entry.tool?.startsWith('store_')) return undefined;
  if (!entry.message || !isJsonLikeContent(entry.message)) return undefined;
  let payload: Record<string, unknown>;
  try {
    payload = valueAsRecord(JSON.parse(entry.message));
  } catch {
    return undefined;
  }
  const item = valueAsRecord(payload.item) as unknown as StoreItem;
  const store = typeof payload.store === 'string' && payload.store ? payload.store : undefined;
  const itemId = typeof payload.itemId === 'string' && payload.itemId
    ? payload.itemId
    : typeof payload.id === 'string' && payload.id
      ? payload.id
      : typeof item.id === 'string' && item.id
        ? item.id
        : undefined;
  const params = new URLSearchParams();
  if (projectId) params.set('project', projectId);
  if (itemId) params.set('highlight', itemId);
  const href = store
    ? `/stores/${encodeURIComponent(store)}${params.toString() ? `?${params.toString()}` : ''}`
    : undefined;
  return {
    ...(store ? { store } : {}),
    ...(itemId ? { itemId } : {}),
    ...(typeof item.id === 'string' ? { item } : {}),
    ...(href ? { href } : {})
  };
}

function StoreEventBlock(props: { event: StoreEvent }) {
  const { event } = props;
  const item = event.item;
  return (
    <div class="store-event">
      <div>
        {event.store && <div class="store-event-store">Store: <code>{event.store}</code></div>}
        {item ? (
          <>
            <div class="store-event-title">{storeItemTitle(item)}</div>
            <div class="store-event-meta">
              {item.type && <span>{item.type}</span>}
              {item.status && <span>{item.status}</span>}
              {event.itemId && <code>{event.itemId}</code>}
            </div>
            {storeItemPreview(item) && <div class="store-event-preview">{storeItemPreview(item)}</div>}
          </>
        ) : (
          <div class="store-event-title">{event.itemId ?? 'Store operation'}</div>
        )}
      </div>
      {event.href && <a class="store-event-link" href={event.href}>Open in Store</a>}
    </div>
  );
}

function artifactHref(sessionId: string, artifactPath: string, token: string | undefined, snapHash?: string): string {
  const encoded = artifactPath.split('/').map(encodeURIComponent).join('/');
  const base = daemonUrl(`/sessions/${encodeURIComponent(sessionId)}/artifacts/${encoded}`);
  const params = new URLSearchParams();
  if (token) params.set('token', token);
  if (snapHash) params.set('snap', snapHash);
  const query = params.toString();
  return query ? `${base}?${query}` : base;
}

function toolArtifactHref(sessionId: string, artifactPath: string, token: string | undefined): string {
  const encoded = artifactPath.split('/').map(encodeURIComponent).join('/');
  const base = daemonUrl(`/sessions/${encodeURIComponent(sessionId)}/tool-artifacts/${encoded}`);
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

function artifactName(artifactPath: string): string {
  const parts = artifactPath.split('/');
  return parts[parts.length - 1] || artifactPath;
}

/** Viewable tile for a deliverable saved via `tools__artifact_save`. Shown inline
 *  (not behind the expand toggle) since the link is the whole point of the call. */
function SavedArtifactCard(props: { artifact: NonNullable<ApprovalLogDetails['savedArtifact']>; sessionId: string; token: string | undefined }) {
  const { artifact } = props;
  return (
    <div class="artifact-tiles saved-artifact">
      <a
        class={`artifact-open is-${artifactKind(artifact.path)}`}
        href={artifactHref(props.sessionId, artifact.path, props.token)}
        target="_blank"
        rel="noopener noreferrer"
      >
        <span class="artifact-open-kind">{artifactKind(artifact.path)}</span>
        <span class="artifact-open-name">{artifact.title || artifactName(artifact.path)}</span>
        <span class="artifact-open-hint">open</span>
      </a>
    </div>
  );
}

/** `label` names what gets copied: a card can hold several of these, and
 *  without it a screen reader offers a list of identical "copy" buttons. */
function CopyButton(props: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const what = props.label ? `Copy ${props.label} to clipboard` : 'Copy to clipboard';
  return (
    <button
      class="approval-copy"
      type="button"
      title={what}
      aria-label={copied ? `${what} — copied` : what}
      onClick={() => {
        navigator.clipboard?.writeText(props.text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }).catch(() => {});
      }}
    >{copied ? 'copied' : 'copy'}</button>
  );
}

function changeDisplayContent(change: ApprovalChange): string {
  return change.displayContent?.trim() || change.content;
}

function hasDistinctCommand(change: ApprovalChange): boolean {
  return Boolean(change.displayContent?.trim()) && change.displayContent?.trim() !== change.content.trim();
}

/** Exact execution detail remains inspectable beside the business content, but
 *  never competes with it for the reviewer's first read. */
function CommandDetail(props: { change: ApprovalChange }) {
  if (!hasDistinctCommand(props.change)) return null;
  // Folded: the command usually repeats the text shown above it verbatim, and
  // the reviewer only needs it to copy or to check the exact target.
  return (
    <details class="approval-command-detail">
      <summary class="approval-command-summary">
        <span class="approval-command-label">Command</span>
        {/* Scrolls horizontally when the command overflows, so it needs to be
            focusable or the tail is keyboard-unreachable. */}
        <code class="approval-command-content" tabIndex={0}>{props.change.content}</code>
        <CopyButton text={props.change.content} label="command" />
      </summary>
      <code class="approval-command-full">{props.change.content}</code>
    </details>
  );
}

/** Agents wrap fetched third-party text in an `<untrusted_input>` tag so the
 *  model treats it as data. The tag is for the model; the reviewer already
 *  knows the quote is someone else's post, so the wrapper is only noise here. */
function stripUntrustedWrapper(text: string): string {
  return text.replace(/<\/?untrusted_input(?:\s[^>]*)?>/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

/** Loose match for "these two strings say the same thing": case, surrounding
 *  punctuation and Markdown heading marks are all noise for this comparison. */
function sameText(a: string | undefined, b: string | undefined): boolean {
  const norm = (v: string) => v.replace(/^#{1,6}\s*/, '').replace(/[\s*_`#:.–—-]+/g, ' ').trim().toLowerCase();
  return Boolean(a && b && norm(a) === norm(b));
}

/**
 * Agents routinely restate a section's own heading as the first line of that
 * section's body — "Source context", "Why this request", "Draft notes" are the
 * card's hardcoded labels, not the author's, so an agent that writes one is
 * echoing the UI back at itself and the reviewer reads it twice. The schema
 * tells agents not to; they do it anyway, and stripping it here fixes every
 * gate already recorded rather than only the ones written after the next
 * prompt change.
 */
function stripEchoedHeading(text: string, title: string): string {
  const lines = text.split('\n');
  const first = lines.findIndex((l) => l.trim() !== '');
  if (first === -1 || !sameText(lines[first], title)) return text;
  // Drop the echoed line plus the blank line that followed it, so the body
  // does not start on a stray gap.
  const rest = lines.slice(first + 1);
  while (rest.length > 0 && rest[0]!.trim() === '') rest.shift();
  return rest.join('\n');
}

/** The original being responded to, quoted beside (or above, when narrow) the
 *  changes so the reviewer judges original ↔ reply without leaving the card. */
function ReferenceBlock(props: { reference: ApprovalReference }) {
  const ref = props.reference;
  const excerpt = ref.excerpt ? stripUntrustedWrapper(ref.excerpt) : undefined;
  // A one-line original (a question, a subject) makes title and excerpt the
  // same sentence, and the card printed it twice in a row. Keep the excerpt,
  // since that is the field the reviewer is told to judge against.
  const title = sameText(ref.title, excerpt) ? undefined : ref.title;
  return (
    <section class="approval-section approval-reference">
      <h4 class="approval-section-title">{ref.label || 'In reply to'}</h4>
      <div class="approval-section-body">
        <div class="approval-reference-quote">
          {(ref.author || title) && (
            <div class="approval-reference-head">
              {ref.author && <span class="approval-reference-author">{ref.author}</span>}
              {title && <span class="approval-reference-title">{title}</span>}
            </div>
          )}
          {/* tabIndex: this box clips at 26em and scrolls, so without it the
              hidden tail of a long original is unreachable by keyboard. */}
          {excerpt && <div class="approval-reference-excerpt" tabIndex={0} role="group" aria-label="Original being responded to"><LogContent value={excerpt} forceMarkdown /></div>}
          {ref.url && <a class="approval-link" href={ref.url} target="_blank" rel="noopener noreferrer">Open original</a>}
        </div>
      </div>
    </section>
  );
}

/** The verbatim actions taken on approval: the first thing a reviewer skims. */
function ChangesBlock(props: { changes: ApprovalChange[]; options: ApprovalOption[] }) {
  const mediaSeen = new Set<string>();
  return (
    <section class="approval-section approval-changes">
      <h4 class="approval-section-title">On approval</h4>
      <div class="approval-section-body">
        {props.changes.map((change, index) => (
          <div class="approval-change" key={index}>
            <div class="approval-change-head">
              <span class="approval-change-label">{change.label || `Action ${index + 1}`}</span>
              {change.optionId && (
                <span class="approval-change-meta">
                  Choice: {props.options.find((option) => option.id === change.optionId)?.label ?? change.optionId}
                </span>
              )}
              <CopyButton text={changeDisplayContent(change)} label={change.label || `action ${index + 1}`} />
            </div>
            {change.displayParts && change.displayParts.length > 1
              ? (
                // A thread: each post on its own, numbered, so the reviewer
                // sees where one ends and the next begins without the agent
                // inventing a separator.
                <ol class="approval-change-parts" aria-label={`${change.displayParts.length} posts in this thread`}>
                  {change.displayParts.map((part, partIndex) => (
                    <li class="approval-change-part" key={partIndex}>
                      <span class="approval-change-part-index" aria-hidden="true">{partIndex + 1}/{change.displayParts!.length}</span>
                      <div class="approval-change-content"><LogContent value={part} forceMarkdown /></div>
                    </li>
                  ))}
                </ol>
              )
              : <div class="approval-change-content"><LogContent value={changeDisplayContent(change)} forceMarkdown /></div>}
            {changeMediaUrls(change).filter((url) => {
              if (mediaSeen.has(url)) return false;
              mediaSeen.add(url);
              return true;
            }).map((url) => <ExternalMediaPreview key={url} url={url} />)}
            <CommandDetail change={change} />
          </div>
        ))}
      </div>
    </section>
  );
}

const IMAGE_ARTIFACT_RE = /\.(png|jpe?g|gif|webp|svg|avif)$/i;
const HTML_ARTIFACT_RE = /\.(html?)$/i;
const PDF_ARTIFACT_RE = /\.pdf$/i;
const VIDEO_ARTIFACT_RE = /\.(mp4|m4v|webm|mov)$/i;
const AUDIO_ARTIFACT_RE = /\.(mp3|m4a|wav|ogg)$/i;
const TEXT_ARTIFACT_RE = /\.(md|markdown|txt|csv|json|log|yaml|yml)$/i;
const MARKDOWN_ARTIFACT_RE = /\.(md|markdown)$/i;

type ExternalMediaKind = 'image' | 'video' | 'audio';

function externalMediaKind(value: string): ExternalMediaKind | undefined {
  try {
    const pathname = new URL(value).pathname;
    if (IMAGE_ARTIFACT_RE.test(pathname)) return 'image';
    if (VIDEO_ARTIFACT_RE.test(pathname)) return 'video';
    if (AUDIO_ARTIFACT_RE.test(pathname)) return 'audio';
  } catch {
    // Invalid URLs are ignored here; the approval normalizer also rejects them.
  }
  return undefined;
}

/** Extract only explicit HTTP(S) media URLs from an approval action. This is a
 * compatibility path for gates written before `media_urls` existed, when a
 * video URL was commonly buried inside the command JSON. */
function extractExternalMediaUrls(value: string): string[] {
  const out: string[] = [];
  for (const match of value.matchAll(/https?:\/\/[^\s"'<>]+/gi)) {
    const raw = match[0].replace(/[),\]}]+$/g, '');
    try {
      const url = new URL(raw);
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !externalMediaKind(url.toString())) continue;
      out.push(url.toString());
    } catch {
      // Ignore malformed URL-like text in the command.
    }
  }
  return out;
}

function changeMediaUrls(change: ApprovalChange): string[] {
  const explicit = change.mediaUrls ?? [];
  const mentioned = [
    change.content,
    change.displayContent,
    ...(change.displayParts ?? []),
  ].flatMap((value) => value ? extractExternalMediaUrls(value) : []);
  return [...new Set([...explicit, ...mentioned])].filter((url) => Boolean(externalMediaKind(url)));
}

function ExternalMediaPreview(props: { url: string }) {
  const kind = externalMediaKind(props.url);
  if (!kind) return null;
  return (
    <div class="approval-change-media">
      <div class="approval-change-media-label">Review {kind}</div>
      {kind === 'video' && <video class="artifact-preview-video" src={props.url} controls preload="metadata" />}
      {kind === 'audio' && <audio class="artifact-preview-audio" src={props.url} controls preload="metadata" />}
      {kind === 'image' && <a class="artifact-preview" href={props.url} target="_blank" rel="noopener noreferrer"><img class="artifact-preview-img" src={props.url} alt="Review media" loading="lazy" /></a>}
      <a class="approval-link approval-change-media-link" href={props.url} target="_blank" rel="noopener noreferrer">Open media</a>
    </div>
  );
}

/** Coarse kind for a tile's label, so a row of files reads at a glance. */
export function artifactKind(path: string): 'image' | 'page' | 'pdf' | 'video' | 'audio' | 'doc' | 'data' | 'file' {
  if (IMAGE_ARTIFACT_RE.test(path)) return 'image';
  if (HTML_ARTIFACT_RE.test(path)) return 'page';
  if (PDF_ARTIFACT_RE.test(path)) return 'pdf';
  if (VIDEO_ARTIFACT_RE.test(path)) return 'video';
  if (AUDIO_ARTIFACT_RE.test(path)) return 'audio';
  if (MARKDOWN_ARTIFACT_RE.test(path) || /\.txt$/i.test(path)) return 'doc';
  if (TEXT_ARTIFACT_RE.test(path)) return 'data';
  return 'file';
}

/** The artifact endpoint already renders a complete, escaped HTML document.
 * Embed it on demand instead of treating that response as Markdown source. */
function TextArtifactPreview(props: { path: string; href: string }) {
  const [open, setOpen] = useState(false);
  const theme = typeof document !== 'undefined' ? document.documentElement.dataset.theme : undefined;
  const href = theme === 'light' || theme === 'dark'
    ? `${props.href}${props.href.includes('?') ? '&' : '?'}theme=${theme}`
    : props.href;
  return (
    <details class="artifact-text" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>{artifactKind(props.path) === 'doc' ? 'Preview document' : 'View data'}</summary>
      {open && <iframe
        class="artifact-preview-frame artifact-text-frame"
        src={href}
        title={`Preview of ${artifactName(props.path)}`}
        sandbox=""
      />}
    </details>
  );
}

/** Media-file path tokens inside gate payload prose (images + audio/video). */
const PAYLOAD_IMAGE_PATH_RE = /[\w.~@/-]+\.(?:png|jpe?g|gif|webp|avif|mp4|m4v|webm|mov|mp3|m4a|wav)\b/gi;

/**
 * Project-relative image paths mentioned anywhere in the gate payload text.
 * Agents routinely name the media a gate covers (a generated diagram, a
 * downloaded repost image) without filling artifact_paths; surfacing those
 * mentions gives the reviewer the actual image with zero agent cooperation.
 * Authorization stays server-side (serveSessionArtifact containment +
 * denylist); a path that 403s/404s simply hides its tile via onError. SVG is
 * deliberately excluded here: only explicitly declared artifact_paths get the
 * script-capable branches.
 */
function detectPayloadImagePaths(details: ApprovalLogDetails, explicit: string[]): string[] {
  const texts = [
    details.summary,
    details.draft,
    details.context,
    details.risk,
    ...(details.changes ?? []).map((c) => c.content),
    ...(details.changes ?? []).map((c) => c.displayContent),
  ].filter((v): v is string => typeof v === 'string');
  const seen = new Set(explicit.map((p) => p.replace(/^\.\//, '')));
  const out: string[] = [];
  for (const text of texts) {
    for (const match of text.matchAll(PAYLOAD_IMAGE_PATH_RE)) {
      const raw = match[0];
      // URL, not a local path: token starting at the //host part, or preceded by a scheme colon.
      if (raw.startsWith('//') || (match.index !== undefined && text[match.index - 1] === ':')) continue;
      const path = raw.replace(/^\.\//, '');
      if (seen.has(path)) continue;
      seen.add(path);
      out.push(path);
    }
  }
  return out;
}

/**
 * Artifact tile + inline media preview for a payload-detected path. Unlike
 * explicit artifact_paths, a detected mention may be stale or a false
 * positive, so the whole item removes itself when the media fails to load.
 * Snapshot-backed items (`snapped`) can also be documents from a delegated
 * gate. Use the explicit artifact preview rules and keep their open tile.
 */
function DetectedMediaItem(props: { path: string; href: string; snapped?: boolean }) {
  const [hidden, setHidden] = useState(false);
  if (hidden) return null;
  const hide = props.snapped ? undefined : () => setHidden(true);
  const preview = props.snapped
    ? <ArtifactPreview path={props.path} href={props.href} />
    : VIDEO_ARTIFACT_RE.test(props.path)
    ? <video class="artifact-preview-video" src={props.href} controls preload="metadata" onError={hide} />
    : AUDIO_ARTIFACT_RE.test(props.path)
      ? <audio class="artifact-preview-audio" src={props.href} controls preload="metadata" onError={hide} />
      : (
        <a class="artifact-preview" href={props.href} target="_blank" rel="noopener noreferrer">
          <img
            class="artifact-preview-img"
            src={props.href}
            alt={artifactName(props.path)}
            loading="lazy"
            onError={hide}
          />
        </a>
      );
  return (
    <div class="artifact-item">
      <div class="artifact-tiles">
        <a class={`artifact-open is-${artifactKind(props.path)}`} href={props.href} target="_blank" rel="noopener noreferrer">
          <span class="artifact-open-kind">{artifactKind(props.path)}</span>
          <span class="artifact-open-name">{artifactName(props.path)}</span>
          <span class="artifact-open-hint">open</span>
        </a>
      </div>
      {preview}
    </div>
  );
}

/** Inline preview widget under an artifact tile: images render directly, HTML
 *  and PDF embed in a height-capped frame. Anything else keeps just the tile. */
function ArtifactPreview(props: { path: string; href: string }) {
  if (IMAGE_ARTIFACT_RE.test(props.path)) {
    return (
      <a class="artifact-preview" href={props.href} target="_blank" rel="noopener noreferrer">
        <img class="artifact-preview-img" src={props.href} alt={artifactName(props.path)} loading="lazy" />
      </a>
    );
  }
  if (HTML_ARTIFACT_RE.test(props.path)) {
    // No allow-same-origin: scripts run against an opaque origin, so the frame
    // cannot read the session token or call the API with the viewer's cookies.
    return <iframe class="artifact-preview-frame" src={props.href} title={artifactName(props.path)} loading="lazy" sandbox="allow-scripts" />;
  }
  if (PDF_ARTIFACT_RE.test(props.path)) {
    // Chrome's built-in PDF viewer does not render inside a sandboxed frame.
    return <iframe class="artifact-preview-frame" src={props.href} title={artifactName(props.path)} loading="lazy" />;
  }
  if (VIDEO_ARTIFACT_RE.test(props.path)) {
    return <video class="artifact-preview-video" src={props.href} controls preload="metadata" />;
  }
  if (AUDIO_ARTIFACT_RE.test(props.path)) {
    return <audio class="artifact-preview-audio" src={props.href} controls preload="metadata" />;
  }
  if (TEXT_ARTIFACT_RE.test(props.path)) {
    return <TextArtifactPreview path={props.path} href={props.href} />;
  }
  return null;
}

/**
 * Pick-among-options menu on an approval gate. Interactive (radio cards) while
 * the gate is pending and actionable; a static list afterwards, with the
 * decided option marked. The recommended option is preselected by the page.
 */
type JudgeSummary = NonNullable<ApprovalLogDetails['judge']>;
type JudgeCandidate = NonNullable<LogVerifySummary['candidates']>[number];

/**
 * The judge's mark on one candidate, sitting directly under the thing it
 * judged. A gate that bounced already carries this verdict; before it was
 * shown here the reviewer had to scroll the folded log to find out which
 * draft the judge rejected and why.
 */
function JudgeStrip(props: { candidate: JudgeCandidate; attempt: number; stale?: boolean; href?: string | undefined }) {
  const candidate = props.candidate;
  const meta = `judge · attempt ${props.attempt + 1}`;
  const metaNode = props.href
    ? <a class="approval-judge-meta" href={props.href} title="Open the judge session">{meta} ›</a>
    : <span class="approval-judge-meta">{meta}</span>;
  if (props.stale) {
    // The draft on the card is not the text this verdict judged. Say so
    // instead of painting an old failure red under a revised draft.
    return (
      <div class="approval-judge-strip is-stale">
        <span class="approval-judge-mark" aria-label="revised since the judge looked">✎</span>
        <span class="approval-judge-note">
          revised since attempt {props.attempt + 1} · not re-judged
          {candidate.critique && <span class="approval-judge-was"> · was: {candidate.critique}</span>}
        </span>
        {metaNode}
      </div>
    );
  }
  const note = candidate.settled
    ? 'unchanged · carried forward'
    : candidate.critique ?? (candidate.pass ? 'passed pre-review' : 'failed pre-review');
  return (
    <div class={`approval-judge-strip ${candidate.pass ? 'is-pass' : 'is-fail'}${candidate.settled ? ' is-settled' : ''}`}>
      <span class="approval-judge-mark" aria-label={candidate.pass ? 'judge pass' : 'judge fail'}>{candidate.pass ? '✓' : '✗'}</span>
      <span class="approval-judge-note">{note}</span>
      {metaNode}
    </div>
  );
}

/**
 * The verdict whose per-candidate marks belong on the card, and whether each
 * mark still describes the text on screen. A skipped marker carries the last
 * real verdict as `previous`; a fingerprint that no longer matches the current
 * candidate text means the draft was revised after the judge looked.
 */
function judgeMarksFor(judge: JudgeSummary | undefined, details: ApprovalLogDetails): {
  attempt: number;
  marks: Map<string, { candidate: JudgeCandidate; stale: boolean }>;
  href?: string | undefined;
  /** The judge's slate-level line (e.g. which letter it would post). Only
      from the current verdict: a carried-forward one judged other text. */
  slate?: JudgeCandidate | undefined;
} | undefined {
  if (!judge) return undefined;
  const source = judge.candidates && judge.candidates.length > 0
    ? judge
    : judge.previous && judge.previous.candidates && judge.previous.candidates.length > 0
      ? judge.previous
      : undefined;
  if (!source?.candidates) return undefined;
  const current = new Map(extractGateCandidates({
    ...(details.options && { options: details.options }),
    ...(details.changes && { changes: details.changes }),
    ...(details.draft && { draft: details.draft }),
  }).map((candidate) => [candidate.id, fingerprintText(candidate.text)]));
  const marks = new Map<string, { candidate: JudgeCandidate; stale: boolean }>();
  for (const candidate of source.candidates) {
    const now = current.get(candidate.id);
    const stale = Boolean(candidate.fingerprint) && now !== undefined && now !== candidate.fingerprint;
    marks.set(candidate.id, { candidate, stale });
  }
  const slate = source === judge && judge.critique
    ? { id: 'slate', pass: judge.verdict === 'pass', critique: judge.critique }
    : undefined;
  return { attempt: source.attempt, marks, href: judge.sessionHref, slate };
}

export function OptionsBlock(props: {
  /** Radio group name, scoped to the owning gate (see ApprovalDetailCard). */
  groupName: string;
  options: ApprovalOption[];
  disabled?: boolean;
  changes: ApprovalChange[];
  selected?: string | undefined;
  decided?: string | undefined;
  onSelect?: ((id: string) => void) | undefined;
  /** Per-candidate verdicts keyed to option ids, with staleness resolved. */
  judgeMarks?: ReturnType<typeof judgeMarksFor> | undefined;
}) {
  const interactive = Boolean(props.onSelect);
  return (
    <section class="approval-section approval-options">
      <h4 class="approval-section-title">Pick one</h4>
      {/* The per-option strips only carry each candidate's own verdict; the
          judge's word on the slate as a whole (its recommendation on a pass)
          lives in the top-level critique and otherwise never reaches the card. */}
      {props.judgeMarks?.slate && (
        <JudgeStrip candidate={props.judgeMarks.slate} attempt={props.judgeMarks.attempt} href={props.judgeMarks.href} />
      )}
      <div class="approval-options-list" role={interactive ? 'radiogroup' : 'list'} aria-label="Options to pick from">
        {props.options.map((opt) => {
          const isDecided = props.decided === opt.id;
          const isSelected = interactive ? props.selected === opt.id : isDecided;
          const changes = props.changes.filter((change) => change.optionId === opt.id);
          const actions = changes.map((change, index) => (
            <div class="approval-option-action" key={index}>
              {changes.length > 1 && (
                <div class="approval-option-action-label">{change.label || `Action ${index + 1}`}</div>
              )}
              <LogContent value={changeDisplayContent(change)} forceMarkdown />
            </div>
          ));
          const body = (
            <div class="approval-option-main">
              <div class="approval-option-label">
                {opt.label}
                {opt.recommended && <span class="approval-option-badge">Recommended</span>}
                {isDecided && <span class="approval-option-badge picked">picked</span>}
              </div>
              {opt.description && <div class="approval-option-desc"><InlineMarkdown value={opt.description} /></div>}
              {/* The selected candidate reads in full, no clamp and no Show
                  full: the reviewer is approving this text, so all of it is
                  on screen. Unselected candidates keep their 3-line CSS clamp;
                  they are there to stay comparable, not to be read end to end. */}
              {actions}
            </div>
          );
          const commandDetails = changes
            .filter(hasDistinctCommand)
            .map((change, index) => <CommandDetail change={change} key={index} />);
          const mark = props.judgeMarks?.marks.get(opt.id);
          const strip = mark
            ? <JudgeStrip candidate={mark.candidate} attempt={props.judgeMarks!.attempt} stale={mark.stale} href={props.judgeMarks!.href} />
            : null;
          return interactive ? (
            <div class={`approval-option interactive${isSelected ? ' selected' : ''}`} key={opt.id}>
              <label class="approval-option-choice">
                <input
                  type="radio"
                  disabled={props.disabled}
                  name={props.groupName}
                  value={opt.id}
                  checked={isSelected}
                  onChange={() => props.onSelect!(opt.id)}
                />
                {body}
              </label>
              {commandDetails}
              {strip}
            </div>
          ) : (
            <div class={`approval-option static${isSelected ? ' selected' : ''}`} role="listitem" key={opt.id}>
              <div class="approval-option-static-body">{body}</div>
              {commandDetails}
              {strip}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** The three answers and what each one does, then what to look at first: what a
 *  reviewer who never saw the session needs before reading the work itself. */
function GateOutcomesBlock(props: { outcomes: GateOutcomes; risk: string | undefined }) {
  const { onApprove, onReject, checkFirst } = props.outcomes;
  const rows = [
    { kind: 'approve', label: 'If you approve', text: onApprove },
    { kind: 'risk', label: 'Risk / consequence', text: props.risk && stripEchoedHeading(props.risk, 'Risk / consequence') },
    { kind: 'changes', label: 'If you ask for changes', text: ON_CHANGES },
    { kind: 'reject', label: 'If you reject', text: onReject ?? DEFAULT_ON_REJECT },
    { kind: 'check', label: 'Check first', text: checkFirst },
  ];
  return (
    <dl class="approval-outcomes">
      {rows.map(({ kind, label, text }) => text && (
        <div class={`approval-outcome is-${kind}`} key={kind}>
          <dt>{label}</dt>
          <dd><LogContent value={text} forceMarkdown /></dd>
        </div>
      ))}
    </dl>
  );
}

function ApprovalDetailCard(props: {
  details: ApprovalLogDetails;
  /** Log entry id. Scopes this card's element ids and its radio group name:
   *  a session can render several gates, and a module-constant radio name
   *  would silently merge them into one group where picking in one clears
   *  the other. */
  entryId: string;
  hideOptions?: boolean | undefined;
  /** The last decision comment before this gate (a judge bounce or a human
   *  reply), folded into the card so the reviewer has it where they decide. */
  priorReview?: PriorReview | undefined;
  sessionId: string;
  token: string | undefined;
  selectedChoice?: string | undefined;
  onSelectChoice?: ((id: string) => void) | undefined;
}) {
  const details = props.details;
  if (details.toolApproval) {
    const approval = details.toolApproval;
    return (
      <div class="approval-card tool-approval-card">
        <h3 class="approval-question">{details.prompt ?? `Approve execution of ${approval.toolName}?`}</h3>
        <section class="approval-section approval-primary">
          <h4 class="approval-section-title">Canonical execution input</h4>
          <div class="approval-section-body"><LogContent value={approval.canonicalInput} /></div>
          {approval.canonicalInputDigest && <div class="approval-meta"><code>SHA-256 {approval.canonicalInputDigest}</code></div>}
        </section>
        <section class="approval-section approval-secondary">
          <h4 class="approval-section-title">Signed raw request</h4>
          <div class="approval-section-body"><LogContent value={approval.signedRawInput} /></div>
          {approval.signedRawInputDigest && <div class="approval-meta"><code>SHA-256 {approval.signedRawInputDigest}</code></div>}
        </section>
        {details.decisionStatus && <section class="approval-section approval-decision"><h4 class="approval-section-title">Decision</h4><div class="approval-section-body">{details.decisionStatus}</div></section>}
        {details.decisionComment && <section class="approval-section approval-secondary"><h4 class="approval-section-title">Reason</h4><div class="approval-section-body"><LogContent value={details.decisionComment} /></div></section>}
        {details.errorMessage && <section class="approval-section approval-risk"><h4 class="approval-section-title">Error</h4><div class="approval-section-body">{details.errorMessage}</div></section>}
      </div>
    );
  }
  // Non-alphanumerics out: an entry id ends up in an id/`for` pair and a radio
  // group name, and a stray quote or space breaks the association silently.
  const idBase = `gate-${props.entryId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const artifactPaths = details.artifactPaths ?? [];
  // Gate-time snapshots: path -> hash. Snapshot-known paths render frozen
  // bytes; when the gate recorded snapshots, they are the authoritative list
  // of payload-mentioned media and client-side sniffing only fills in for
  // older gates recorded before snapshotting existed.
  const snapshots = details.artifactSnapshots ?? [];
  const snapshotByPath = new Map(snapshots.map((s) => [s.path, s.hash]));
  const snapshotOnlyPaths = snapshots.map((s) => s.path).filter((p) => !artifactPaths.includes(p));
  const detectedImagePaths = snapshots.length > 0
    ? []
    : detectPayloadImagePaths(details, artifactPaths);
  const changes = details.changes ?? [];
  const options = details.options ?? [];
  const optionIds = new Set(options.map((option) => option.id));
  const optionChanges = changes.filter((change) => change.optionId && optionIds.has(change.optionId));
  const standaloneChanges = changes.filter((change) => !change.optionId || !optionIds.has(change.optionId));
  const decidedOptionLabel = details.decisionChoice
    ? options.find((o) => o.id === details.decisionChoice)?.label ?? details.decisionChoice
    : undefined;
  const decisionLabel = details.decisionStatus ? gateDecisionText(details, decidedOptionLabel) : '';
  const primary = details.draft
    ? { title: 'Draft', body: <LogContent value={details.draft} forceMarkdown /> }
    : details.draftUrl
        ? { title: 'Draft', body: <a class="approval-link" href={details.draftUrl} target="_blank" rel="noopener noreferrer">{details.draftUrl}</a> }
        : details.summary && changes.length === 0 && !details.artifactUrl && artifactPaths.length === 0
          ? { title: 'Review', body: <LogContent value={details.summary} forceMarkdown /> }
          : undefined;
  const showSummary = Boolean(details.summary) && primary?.title !== 'Review';
  // With structured changes present, the draft is supporting detail, not the
  // thing under review: collapse it so the change boxes stay the focal point.
  // Same on a pick gate whose options carry their own text: the cards already
  // show every candidate, so the prose draft would make the reviewer read each
  // one twice. A pick gate with bare options (no per-option change) keeps the
  // draft open, since then it is the only place the candidates live.
  const judge = details.judge;
  const reviewEscalation = details.reviewEscalation;
  const judgeMarks = judgeMarksFor(judge, details);
  // A gate with no options is one draft: the judge's verdict on it is the sole
  // candidate when the gate recorded one, else the marker's own verdict. A
  // skipped marker with no earlier verdict still gets a strip, carrying the
  // reason it was never judged.
  const soloMark = judge && options.length === 0
    ? judgeMarks
      ? [...judgeMarks.marks.values()][0]
      : { candidate: { id: 'draft', pass: judge.verdict === 'pass', ...(judge.critique && { critique: judge.critique }) } as JudgeCandidate, stale: false }
    : undefined;
  const soloAttempt = judgeMarks?.attempt ?? judge?.attempt ?? 0;
  const optionsCarryText = options.length > 0 && options.every((o) => optionChanges.some((c) => c.optionId === o.id));
  // The agent said what each answer does (`on_approve`), so the reviewer can
  // decide from the top of the card and background folds. Approving is off while
  // a strict review blocks the draft, so that gate keeps its own explanation.
  const explained = Boolean(details.onApprove) && !reviewEscalation;
  const hasArtifact = Boolean(details.artifactUrl) || artifactPaths.length > 0;
  // With nothing to run and nothing to pick, the saved artifact is the work.
  const workIsArtifact = hasArtifact && changes.length === 0 && options.length === 0;
  // Its own title says what it is, so the "Artifact" label would only add a line.
  const titledWork = workIsArtifact && Boolean(details.artifactTitle);
  const demotePrimary = Boolean(primary) && (optionsCarryText || (options.length === 0 && standaloneChanges.length > 0) || (explained && hasArtifact));
  const contextOpen = changes.length === 0 && !explained;
  const primaryTitle = primary && demotePrimary && optionsCarryText ? `${primary.title} notes` : primary?.title;
  const links = [
    details.draftUrl ? <a class="approval-link" href={details.draftUrl} target="_blank" rel="noopener noreferrer">Open draft</a> : null,
  ].filter(Boolean);
  const hasContent = details.prompt || details.onApprove || details.onReject || details.checkFirst || details.blocks?.length || primary || details.artifactUrl || changes.length > 0 || options.length > 0 || details.reference || details.risk || showSummary || details.context || links.length > 0 || artifactPaths.length > 0 || snapshotOnlyPaths.length > 0 || detectedImagePaths.length > 0 || decisionLabel || details.decisionComment || details.errorMessage || judge || reviewEscalation;
  if (!hasContent) return null;

  // The answers already say where and when, so on an explained gate these
  // facts back up the work instead of standing in front of it.
  const glance = <AnswerBlocks blocks={details.blocks} label="At a glance" />;
  const artifacts = (
    <>
      {details.artifactUrl && (
        <section class="approval-section approval-artifact">
          <h4 class="approval-section-title">Artifact</h4>
          <div class="approval-section-body approval-artifact-body">
            <a class="approval-link" href={details.artifactUrl} title={details.artifactUrl} target="_blank" rel="noopener noreferrer">{(artifactPaths.length === 0 && details.artifactTitle) || 'Open artifact'}</a>
            <ExternalMediaPreview url={details.artifactUrl} />
          </div>
        </section>
      )}
      {(artifactPaths.length > 0 || snapshotOnlyPaths.length > 0 || detectedImagePaths.length > 0) && (
        <section class="approval-section approval-artifact">
          {!titledWork && <h4 class="approval-section-title">{artifactPaths.length + snapshotOnlyPaths.length + detectedImagePaths.length > 1 ? 'Artifacts' : 'Artifact'}</h4>}
          <div class="approval-section-body approval-artifact-body">
            {artifactPaths.map((path, index) => {
              const href = artifactHref(props.sessionId, path, props.token, snapshotByPath.get(path));
              const title = index === 0 ? details.artifactTitle : undefined;
              return (
                <div class="artifact-item" key={path}>
                  <div class="artifact-tiles">
                    <a class={`artifact-open is-${artifactKind(path)}${title ? ' is-titled' : ''}`} href={href} target="_blank" rel="noopener noreferrer">
                      <span class="artifact-open-kind">{artifactKind(path)}</span>
                      <span class="artifact-open-name" title={path}>{title ?? artifactName(path)}</span>
                      <span class="artifact-open-hint">open</span>
                    </a>
                  </div>
                  <ArtifactPreview path={path} href={href} />
                </div>
              );
            })}
            {snapshotOnlyPaths.map((path) => (
              <DetectedMediaItem key={path} path={path} href={artifactHref(props.sessionId, path, props.token, snapshotByPath.get(path))} snapped />
            ))}
            {detectedImagePaths.map((path) => (
              <DetectedMediaItem key={path} path={path} href={artifactHref(props.sessionId, path, props.token)} />
            ))}
          </div>
        </section>
      )}
    </>
  );

  return (
    <div class="approval-card">
      {/* A heading, not a div: it is the actual ask, so heading navigation has
          to land on it. Without this a screen-reader user tabbing by heading
          skipped straight past the question the whole card exists to pose. */}
      {details.prompt && <h3 class="approval-question"><InlineMarkdown value={details.prompt} /></h3>}
      {explained && <GateOutcomesBlock outcomes={details} risk={details.risk} />}
      {workIsArtifact && artifacts}
      {!explained && glance}
      {reviewEscalation && (
        <section class="approval-section approval-review-escalation" role="note" aria-labelledby={`${idBase}-review-escalation`}>
          <h4 class="approval-section-title" id={`${idBase}-review-escalation`}>Revision needs your input</h4>
          <div class="approval-section-body">
            <p>This draft remains blocked after {reviewEscalation.attempts} automated review {reviewEscalation.attempts === 1 ? 'attempt' : 'attempts'}.</p>
            <LogContent value={reviewEscalation.critique} forceMarkdown />
            <p>Send guidance for another revision, or stop this action. Approval is unavailable until a revision passes review.</p>
          </div>
        </section>
      )}
      {/* What approving does in the world comes first: the reviewer needs it
          before reading any candidate, not after scrolling past all of them.
          role="note" so the warning survives without the amber wash, which is
          otherwise the only thing marking this section as different in kind. */}
      {details.risk && !explained && (
        <section class="approval-section approval-risk" role="note" aria-labelledby={`${idBase}-risk`}>
          <h4 class="approval-section-title" id={`${idBase}-risk`}>Risk / consequence</h4>
          <div class="approval-section-body"><LogContent value={stripEchoedHeading(details.risk, 'Risk / consequence')} forceMarkdown /></div>
        </section>
      )}
      {/* Reply gates are read as a comparison, not a sequence: the reviewer's
          real question is "does this answer that?". Pairing the two columns
          puts both halves in one glance. A pick gate keeps them stacked, since
          the response there lives in the options menu, not in changes. */}
      {details.reference && standaloneChanges.length > 0 && options.length === 0 ? (
        <div class="approval-compare">
          <ReferenceBlock reference={details.reference} />
          <ChangesBlock changes={standaloneChanges} options={options} />
        </div>
      ) : (
        <>
          {details.reference && <ReferenceBlock reference={details.reference} />}
          {standaloneChanges.length > 0 && <ChangesBlock changes={standaloneChanges} options={options} />}
        </>
      )}
      {explained && glance}
      {soloMark && <JudgeStrip candidate={soloMark.candidate} attempt={soloAttempt} stale={soloMark.stale} href={judgeMarks?.href ?? judge?.sessionHref} />}
      {!workIsArtifact && artifacts}
      {primary && (demotePrimary
        ? (
          <details class="approval-section approval-context">
            <summary>{primaryTitle}</summary>
            <div class="approval-section-body">{primary.body}</div>
          </details>
        )
        : (
          <section class="approval-section approval-primary">
            <h4 class="approval-section-title">{primary.title}</h4>
            <div class="approval-section-body">{primary.body}</div>
          </section>
        ))}
      {links.length > 0 && (
        <section class="approval-section approval-links">
          <h4 class="approval-section-title">Links</h4>
          <div class="approval-link-row">{links}</div>
        </section>
      )}
      {showSummary && (options.length > 0 || explained
        // On a pick gate the per-option descriptions already say what separates
        // the alternatives, which is the only part of the summary that changes the
        // decision; the rest tends to restate the candidates or the buttons. Start
        // it collapsed there, and on a gate that already says what each answer
        // does. On any other yes/no gate nothing else explains the ask, so it
        // stays open.
        ? (
          <details class="approval-section approval-secondary approval-summary-collapsed">
            <summary>Why this request</summary>
            <div class="approval-section-body"><LogContent value={stripEchoedHeading(details.summary!, 'Why this request')} forceMarkdown /></div>
          </details>
        )
        : (
          <section class="approval-section approval-secondary">
            <h4 class="approval-section-title">Why this request</h4>
            <div class="approval-section-body"><LogContent value={stripEchoedHeading(details.summary!, 'Why this request')} forceMarkdown /></div>
          </section>
        ))}
      {details.context && (
        <details class={`approval-section approval-context${contextOpen ? ' approval-context-open' : ''}`} open={contextOpen}>
          <summary>Source context</summary>
          <div class="approval-section-body"><LogContent value={stripEchoedHeading(details.context, 'Source context')} forceMarkdown /></div>
        </details>
      )}
      {/* What the previous round said, folded: it explains why this draft looks
          the way it does, but the candidates already carry the judge's marks,
          so it opens on demand rather than pushing the pick down the page. */}
      {props.priorReview && (
        <details class="approval-section approval-secondary approval-summary-collapsed approval-prior-review">
          <summary>
            Previous review
            <span class="approval-prior-review-meta">
              {gateDecisionText({
                decisionStatus: props.priorReview.status ?? 'commented',
                ...(props.priorReview.reviewer && { decisionReviewer: props.priorReview.reviewer }),
                ...(props.priorReview.fromChat && { decisionFromChat: true }),
              })}
            </span>
          </summary>
          <div class="approval-section-body"><LogContent value={props.priorReview.comment} forceMarkdown /></div>
        </details>
      )}
      {!props.hideOptions && options.length > 0 && (
        // Last content section by design: the feed auto-scrolls to the end, so
        // the reviewer lands here, and the pick sits directly above the
        // Approve/Reject/Comment row it feeds. Evidence above, decision below.
        <OptionsBlock
          groupName={`${idBase}-pick`}
          options={options}
          changes={optionChanges}
          selected={props.selectedChoice}
          decided={details.decisionChoice}
          onSelect={props.onSelectChoice}
          judgeMarks={judgeMarks}
        />
      )}
      {decisionLabel && (
        <section class="approval-section approval-decision">
          <h4 class="approval-section-title">Decision</h4>
          <div class="approval-section-body">{decisionLabel}</div>
        </section>
      )}
      {details.decisionComment && (
        <section class="approval-section approval-secondary">
          <h4 class="approval-section-title">Comment</h4>
          <div class="approval-section-body"><LogContent value={details.decisionComment} forceMarkdown /></div>
        </section>
      )}
      {details.errorMessage && (
        <section class="approval-section approval-risk">
          <h4 class="approval-section-title">Error</h4>
          <div class="approval-section-body">{details.errorMessage}</div>
        </section>
      )}
    </div>
  );
}

function formatSessionDuration(durationMs: number | undefined): string | undefined {
  if (durationMs === undefined || durationMs < 0) return undefined;
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes < 60) return remainder ? `${minutes}m ${remainder}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const minuteRemainder = minutes % 60;
  return minuteRemainder ? `${hours}h ${minuteRemainder}m` : `${hours}h`;
}

/**
 * What the child is doing, on the parent's own card. A running card otherwise
 * shows only the task the child was handed, so the reader had to open the child
 * session to learn what it was working on.
 *
 * Two sources, in order of freshness: the child's own event stream when a live
 * slot is free (moves with every step the child takes), and otherwise the newest
 * tool step captured in the parent's last fetch, which only advances when the
 * parent's log refetches.
 */
function SubagentActivity(props: { session: LogSubagentSession; projectId?: string }) {
  const s = props.session;
  const activity = s.activity;
  const live = Boolean(props.projectId)
    && !s.synthetic
    && (isExecutingCardStatus(s.status) || isExecutingCardStatus(s.displayStatus));
  const slot = useTailSlot(live);
  const tail = useSessionTail(s.sessionId, props.projectId ?? '', live && slot);

  // Each new tail line restarts the timer, so the elapsed value answers "how
  // long has it been on this step" rather than how long the card has existed.
  const [since, setSince] = useState(() => Date.now());
  useEffect(() => { setSince(Date.now()); }, [tail?.text]);
  const running = tail ? true : activity?.running === true;
  const now = useNow(running);

  if (!tail && !activity) return null;
  const startedAt = tail ? since : activity!.startedAt;
  const elapsed = running ? formatSessionDuration(Math.max(0, now - startedAt)) : undefined;
  const label = tail ? 'now' : activity!.running ? 'now' : 'last';
  const tool = tail ? tail.tool && tail.text : activity!.tool;
  const detail = tail ? (tail.tool ? undefined : tail.text) : activity!.detail;
  const steps = activity?.steps;
  const meta = [steps !== undefined ? `step ${steps}` : undefined, elapsed].filter(Boolean).join(' · ');
  return (
    <span class={`subagent-activity${running ? ' is-running' : ''}`}>
      <span class="subagent-activity-label">{label}</span>
      {tool && <code class="subagent-activity-tool">{tool}</code>}
      {detail && <span class="subagent-activity-detail">{detail}</span>}
      {meta && <span class="subagent-activity-meta">{meta}</span>}
    </span>
  );
}

/**
 * Per-candidate verdicts of a slate gate, one line each: mark, candidate id,
 * and the judge's one-line reason. A settled entry was carried forward from an
 * earlier attempt because its text did not change, so the reader can tell "the
 * judge re-checked A" from "A kept its earlier pass" at a glance.
 */
export function CandidateVerdictList(props: { candidates: NonNullable<LogVerifySummary['candidates']> }) {
  return (
    <ul class="verify-candidates" aria-label="Verdict per candidate">
      {props.candidates.map((candidate) => (
        <li key={candidate.id} class={`verify-candidate ${candidate.pass ? 'is-pass' : 'is-fail'}${candidate.settled ? ' is-settled' : ''}`}>
          <span class="verify-candidate-mark" aria-label={candidate.pass ? 'pass' : 'fail'}>{candidate.pass ? '✓' : '✗'}</span>
          <span class="verify-candidate-id">{candidate.id}</span>
          {candidate.settled
            ? <span class="verify-candidate-note">unchanged · carried forward</span>
            : candidate.critique && <span class="verify-candidate-note">{candidate.critique}</span>}
        </li>
      ))}
    </ul>
  );
}

function VerifyEventCard(props: { event: Extract<LogSubagentEvent, { type: 'verify' }> }) {
  const event = props.event;
  const name = event.mode === 'inline' ? 'Inline criteria' : 'Judge setup';
  const breadcrumb = event.breadcrumb.map((entry) => entry.agentName).join(' › ');
  const failed = event.verdict === 'fail' || event.verdict === 'error';
  const statusClass = event.verdict === 'pass' ? 'completed' : event.verdict === 'skipped' ? 'skipped' : 'error';
  const ownerName = event.breadcrumb.at(-1)?.agentName ?? 'owning session';
  const inner = (
    <>
      <span class={`chip status ${statusClass}`}>{event.displayStatus}</span>
      <span class="subagent-identity">
        <span class="subagent-name">{name}</span>
        <span class="subagent-role judge">Judge</span>
      </span>
      <code class="subagent-id">{event.judge ?? 'inline'}</code>
      <span class="subagent-context">
        <strong>{event.attemptLabel}</strong>
        {breadcrumb && <span>{breadcrumb}</span>}
        <time dateTime={new Date(event.time).toISOString()}>{formatLogTime(event.time)}</time>
      </span>
      {event.candidates && event.candidates.length > 0
        ? <span class="verify-event-critique"><CandidateVerdictList candidates={event.candidates} /></span>
        : event.critique && <span class="verify-event-critique">{event.critique}</span>}
    </>
  );
  const row = event.href
    ? <a class={`subagent-event verify-event${failed ? ' is-failure' : ''}`} href={event.href} aria-label={`Open inline Judge event in ${ownerName}`}>{inner}<span class="subagent-open-cue" aria-hidden="true">open ›</span></a>
    : <div class={`subagent-event verify-event${failed ? ' is-failure' : ''}`}>{inner}</div>;
  return <div class="subagent-tree-node is-important" data-event-id={event.id}>{row}</div>;
}

function ReviewerFeedbackEventCard(props: { event: Extract<LogSubagentEvent, { type: 'reviewer-feedback' }> }) {
  const event = props.event;
  const breadcrumb = event.breadcrumb.map((entry) => entry.agentName).join(' › ');
  const ownerName = event.breadcrumb.at(-1)?.agentName ?? 'owning session';
  const inner = (
    <>
      <span class="chip status commented">{event.displayStatus}</span>
      <span class="subagent-identity">
        <span class="subagent-name">Reviewer feedback</span>
        <span class="subagent-role reviewer">Human</span>
      </span>
      <span class="subagent-context">
        <strong>{event.roundLabel}</strong>
        {event.reviewer && <span>by {event.reviewer}</span>}
        {breadcrumb && <span>{breadcrumb}</span>}
        <time dateTime={new Date(event.time).toISOString()}>{formatLogTime(event.time)}</time>
      </span>
      <span class="reviewer-feedback-comment">{event.comment}</span>
    </>
  );
  const row = event.href
    ? <a class="subagent-event reviewer-feedback-event" href={event.href} aria-label={`Open reviewer feedback in ${ownerName}`}>{inner}<span class="subagent-open-cue" aria-hidden="true">open ›</span></a>
    : <div class="subagent-event reviewer-feedback-event">{inner}</div>;
  return <div class="subagent-tree-node is-important" data-event-id={event.id}>{row}</div>;
}

/** Statuses the card treats as still executing, mirroring the runtime's own
 * projection without pulling a node module into the browser bundle. */
function isExecutingCardStatus(status: string | undefined): boolean {
  return status === 'preparing' || status === 'running' || status === 'resuming'
    || status === 'continuing' || status === 'run' || status === 'revising';
}

/** How a delegated child ended, in one word, for its row in the parent's log. */
export function delegateStatusWord(session: LogSubagentSession): string {
  if (session.errorMessage || session.status === 'error' || session.displayStatus === 'error') return 'Failed';
  if (session.report?.status === 'incomplete') return 'Incomplete';
  if (session.report?.status === 'idle') return 'Idle';
  if (isExecutingCardStatus(session.status) || isExecutingCardStatus(session.displayStatus)) return 'Working';
  if (session.status === 'suspended') return 'Paused';
  if (session.status === 'completed' || session.displayStatus === 'completed') return 'Completed';
  const raw = session.displayStatus || session.status;
  return raw.charAt(0).toLocaleUpperCase() + raw.slice(1);
}

export function delegateStatusTone(session: LogSubagentSession): 'ok' | 'bad' | 'wait' | 'busy' {
  const word = delegateStatusWord(session);
  if (word === 'Failed' || word === 'Incomplete') return 'bad';
  if (word === 'Working') return 'busy';
  if (word === 'Paused') return 'wait';
  return 'ok';
}

function reportPresentation(report: NonNullable<LogSubagentSession['report']>): {
  label: string;
  chipClass: string;
  toneClass: string;
  mark: string;
} {
  switch (report.status) {
    case 'complete': return { label: 'completed', chipClass: 'completed', toneClass: 'is-success', mark: '✓' };
    case 'idle': return { label: 'idle', chipClass: 'idle', toneClass: 'is-idle', mark: '–' };
    case 'pass': return { label: 'passed', chipClass: 'completed', toneClass: 'is-success', mark: '✓' };
    case 'incomplete': return { label: 'incomplete', chipClass: 'error', toneClass: 'is-warning', mark: '⚠' };
    case 'skipped': return { label: 'not judged', chipClass: 'skipped', toneClass: 'is-warning', mark: '⚠' };
    case 'fail': return { label: 'failed', chipClass: 'error', toneClass: 'is-failure', mark: '✗' };
    case 'error': return { label: 'error', chipClass: 'error', toneClass: 'is-failure', mark: '✗' };
  }
}

/** A report body opens as a preview: a manager can own several descendants,
 *  each with a multi-page report, and all of them in full buries the log.
 *  The toggle only appears when the body actually overflows the preview. */
function ReportBody(props: { body: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !open) setOverflows(el.scrollHeight > el.clientHeight + 1);
  }, [props.body, open]);
  return (
    <>
      <div ref={ref} class={`subagent-report-body${open ? '' : ' is-folded'}${overflows && !open ? ' has-more' : ''}`}>
        <LogContent value={props.body} forceMarkdown />
      </div>
      {overflows && (
        <button type="button" class="subagent-report-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Show less' : 'Show full report'}
        </button>
      )}
    </>
  );
}

/** One report renderer for every descendant role. The runtime adapts ordinary
 * outcomes and Judge verdicts into this shape before they reach the browser. */
function DescendantReportBlock(props: {
  report: NonNullable<LogSubagentSession['report']>;
  expanded: boolean;
}) {
  const { report, expanded } = props;
  const presentation = reportPresentation(report);
  return (
    <div class={`subagent-card-report ${presentation.toneClass}`}>
      <p class="subagent-report-headline">
        <span class="subagent-report-mark" aria-hidden="true">{presentation.mark}</span>
        <InlineMarkdown value={report.headline} />
      </p>
      {expanded && report.body && <ReportBody body={report.body} />}
      {expanded && report.items && report.items.length > 0 && (
        <ul class="verify-candidates subagent-report-items" aria-label="Report items">
          {report.items.map((item) => (
            <li key={item.id} class={`verify-candidate ${item.pass ? 'is-pass' : 'is-fail'}${item.carriedForward ? ' is-settled' : ''}`}>
              <span class="verify-candidate-mark" aria-label={item.pass ? 'pass' : 'fail'}>{item.pass ? '✓' : '✗'}</span>
              <span class="verify-candidate-id">{item.id}</span>
              {item.carriedForward
                ? <span class="verify-candidate-note">unchanged · carried forward</span>
                : item.detail && <span class="verify-candidate-note">{item.detail}</span>}
            </li>
          ))}
        </ul>
      )}
      {expanded && report.artifacts && report.artifacts.length > 0 && (
        <ul class="subagent-artifacts" aria-label="Artifacts produced by this subagent">
          {report.artifacts.map((artifact) => (
            <li key={artifact}>
              {/^https?:\/\//i.test(artifact)
                ? <a href={artifact} target="_blank" rel="noopener noreferrer">{artifact}</a>
                : <code>{artifact}</code>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The judge runs under one delegated call, folded to a single line. Only the
 *  latest verdict is about the draft on the card; every earlier attempt judged
 *  a draft that no longer exists. So the line names the latest verdict and
 *  counts the rest, opens to the latest verdict's lines, and keeps the earlier
 *  attempts behind a second fold inside. */
function JudgeDrawer(props: { judges: LogSubagentSession[]; projectId?: string; expanded: boolean }) {
  const ordered = [...props.judges].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const latest = ordered[ordered.length - 1]!;
  const earlier = ordered.slice(0, -1);
  const verdict = latest.verdict ?? latest.report?.status;
  const word = verdict === 'pass' ? 'passed'
    : verdict === 'fail' ? 'failed'
      : verdict === 'skipped' ? 'not judged'
        : verdict === 'error' ? 'errored'
          : isExecutingCardStatus(latest.status) ? 'running' : 'pending';
  const tone = verdict === 'pass' ? 'is-success' : verdict === 'fail' || verdict === 'error' ? 'is-failure' : 'is-warning';
  const rejections = earlier.filter((s) => (s.verdict ?? s.report?.status) === 'fail').length;
  // The runtime's label already says "Judge attempt 2 of 4"; the line names
  // the judge once, so drop that prefix here.
  const attempt = latest.attemptLabel?.replace(/^judge\s+/i, '') ?? (latest.attempt !== undefined ? `attempt ${latest.attempt + 1}` : undefined);
  const summary = [
    `Judge ${word}${attempt ? ` on ${attempt}` : ''}`,
    rejections > 0 ? `${rejections} earlier ${rejections === 1 ? 'rejection' : 'rejections'}` : earlier.length > 0 ? `${earlier.length} earlier` : undefined,
  ].filter(Boolean).join(' · ');
  return (
    <details class={`judge-drawer ${tone}`}>
      <summary>
        <span class="judge-drawer-mark" aria-hidden="true">{verdict === 'pass' ? '✓' : verdict === 'fail' || verdict === 'error' ? '✗' : '⚖'}</span>
        <span>{summary}</span>
      </summary>
      <SubagentCard session={latest} expanded={props.expanded} {...(props.projectId && { projectId: props.projectId })} />
      {earlier.length > 0 && (
        <details class="judge-drawer-earlier">
          <summary>{earlier.length === 1 ? 'earlier attempt' : `${earlier.length} earlier attempts`}, on drafts since revised</summary>
          {earlier.reverse().map((s) => <SubagentCard key={s.sessionId} session={s} expanded={props.expanded} {...(props.projectId && { projectId: props.projectId })} />)}
        </details>
      )}
    </details>
  );
}

function SubagentCard(props: { session: LogSubagentSession; projectId?: string; expanded: boolean }) {
  const s = props.session;
  const name = s.agent.name || s.agent.id;
  const judge = s.kinds?.includes('judge') === true;
  const report = s.report;
  const presentation = report ? reportPresentation(report) : undefined;
  const breadcrumb = s.breadcrumb?.map((entry) => entry.agentName).join(' › ');
  const duration = formatSessionDuration(s.durationMs);
  const contextLabel = judge && report ? undefined : s.label;
  // A Judge's evidence is the reason the parent was allowed to proceed, so it
  // remains fully readable even when the owning delegated call is collapsed.
  const showFullCard = props.expanded || judge;
  const showExpandedContent = showFullCard || isExecutingCardStatus(s.status);
  const nested = [
    ...(s.children ?? []).map((session) => ({ type: 'session' as const, time: session.createdAt, session })),
    ...(s.events ?? []).map((event) => ({ type: 'event' as const, time: event.time, event })),
  ].sort((a, b) => a.time - b.time);
  // Session cards are structural context, so keep them visible when the owning
  // tool row is collapsed. Inline event detail remains part of the expanded
  // history unless this branch is still executing.
  const visibleNested = nested.filter((item) => item.type === 'session' || showExpandedContent);
  const isJudgeSession = (item: typeof nested[number]) => item.type === 'session' && item.session.kinds?.includes('judge') === true;
  const judgeChildren = visibleNested.flatMap((item) => (isJudgeSession(item) && item.type === 'session' ? [item.session] : []));
  const otherNested = visibleNested.filter((item) => !isJudgeSession(item));
  const inner = (
    <>
      <span class={`chip status ${presentation?.chipClass ?? s.displayStatus}`}>
        {presentation?.label ?? s.displayStatus}
      </span>
      <span class="subagent-identity">
        <span class="subagent-name">{name}</span>
        {judge && <span class="subagent-role judge">Judge</span>}
      </span>
      <code class="subagent-id">{s.synthetic ? `call ${s.sessionId}` : s.sessionId}</code>
      {(contextLabel || breadcrumb || s.createdAt) && (
        <span class="subagent-context">
          {contextLabel && <strong>{contextLabel}</strong>}
          {breadcrumb && <span>{breadcrumb}</span>}
          {s.createdAt && <time dateTime={new Date(s.createdAt).toISOString()}>{formatLogTime(s.createdAt)}</time>}
          {duration && <span>{duration} active</span>}
        </span>
      )}
      <SubagentActivity session={s} {...(props.projectId && { projectId: props.projectId })} />
      {s.errorMessage && <span class="subagent-error">{s.errorMessage}</span>}
      {showExpandedContent && s.command && <span class="subagent-command">{s.command}</span>}
    </>
  );
  const row = s.href
    ? <a class="subagent-event" href={s.href} aria-label={`Open subagent session ${name || s.sessionId}`}>{inner}<span class="subagent-open-cue" aria-hidden="true">open ›</span></a>
    : <div class="subagent-event">{inner}</div>;
  return (
    <div class={`subagent-tree-node${s.important ? ' is-important' : ''}`} data-session-id={s.sessionId}>
      <div class={`subagent-card${presentation ? ` ${presentation.toneClass}` : ''}`}>
        {row}
        {report && <DescendantReportBlock report={report} expanded={showFullCard} />}
      </div>
      {visibleNested.length > 0 && (
        <div class="subagent-children" aria-label={`Important descendants and events of ${name}`}>
          {otherNested.map((item) => item.type === 'session'
            ? <SubagentCard key={item.session.sessionId} session={item.session} expanded={props.expanded} {...(props.projectId && { projectId: props.projectId })} />
            : item.event.type === 'reviewer-feedback'
              ? <ReviewerFeedbackEventCard key={item.event.id} event={item.event} />
              : <VerifyEventCard key={item.event.id} event={item.event} />)}
          {judgeChildren.length > 0 && <JudgeDrawer judges={judgeChildren} expanded={props.expanded} {...(props.projectId && { projectId: props.projectId })} />}
        </div>
      )}
    </div>
  );
}

/**
 * The run's own report, on the outcome-call row that
 * delivered it. Rendered outside the expand toggle on purpose: this call is the
 * run's answer rather than a step of the work, so the reader who scrolls to the
 * end of the log must land on the report itself, not on a collapsed row whose
 * raw JSON input happens to contain it. The toggle still opens the verbatim
 * input/output underneath.
 */
function RunOutcomeCard(props: { outcome: NonNullable<ApprovalLogDetails['runOutcome']> }) {
  const outcome = props.outcome;
  const artifacts = outcome.artifacts ?? [];
  const mark = outcome.kind === 'incomplete' ? '⚠' : outcome.kind === 'idle' ? '–' : '✓';
  return (
    <div class={`run-outcome${outcome.kind === 'complete' ? '' : ` is-${outcome.kind}`}`}>
      <p class="run-outcome-verdict">
        <span class="run-outcome-mark" aria-hidden="true">{mark}</span>
        <InlineMarkdown value={outcome.headline} />
      </p>
      <AnswerBlocks blocks={outcome.blocks} label="Report" />
      {outcome.body && (
        <div class="run-outcome-body"><LogContent value={outcome.body} forceMarkdown /></div>
      )}
      {artifacts.length > 0 && (
        <ul class="subagent-artifacts" aria-label="Artifacts produced by this run">
          {artifacts.map((artifact) => (
            <li key={artifact}>
              {/^https?:\/\//i.test(artifact)
                ? <a href={artifact} target="_blank" rel="noopener noreferrer">{artifact}</a>
                : <code>{artifact}</code>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const toolTokenFmt = new Intl.NumberFormat('en-US');

function ToolTokenUsageStrip(props: { usage?: ApprovalLogDetails['tokenUsage']; contextAddedTokens?: number | undefined; returnedBytes?: number | undefined }) {
  const metrics: Array<{ label: string; value: string; title?: string }> = [];
  if (props.usage) {
    const cached = Math.max(0, props.usage.cachedInput);
    metrics.push(
      { label: 'input', value: toolTokenFmt.format(Math.max(0, props.usage.input - cached)) },
      { label: 'output', value: toolTokenFmt.format(Math.max(0, props.usage.output)) },
      { label: 'cached input', value: toolTokenFmt.format(cached) },
    );
  }
  if (props.contextAddedTokens !== undefined) metrics.push({
    label: props.contextAddedTokens < 0 ? 'context change' : 'context added',
    value: `${props.contextAddedTokens >= 0 ? '+' : ''}${toolTokenFmt.format(props.contextAddedTokens)}`,
    title: 'Total model input minus the previous recorded model step’s total input, including cached tokens. Not a measurement of this tool’s output.',
  });

  return (
    <div class="tool-token-usage" aria-label="Model token usage" title={props.returnedBytes !== undefined ? `Tool returned ${toolTokenFmt.format(props.returnedBytes)} bytes (serialized UTF-8 response, not tokens).` : undefined}>
      {metrics.map((metric) => (
        <span class="tool-token-metric" key={metric.label} title={metric.title}>
          <span class="tool-token-label">{metric.label}</span>
          <span class="tool-token-value">{metric.value}</span>
        </span>
      ))}
    </div>
  );
}

/**
 * Tail of a tool call still in flight. Fixed height with its own scroller: the
 * page follows the bottom of the feed while a run is live, so a block that grew
 * with the output would shove the rest of the log off-screen. Sticks to the
 * newest line unless the reader scrolls up to read something.
 */
function LiveOutput(props: { value: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const stuck = useRef(true);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !stuck.current) return;
    el.scrollTop = el.scrollHeight;
  }, [props.value]);

  return (
    <pre
      class="live-output"
      ref={ref}
      onScroll={() => {
        const el = ref.current;
        if (!el) return;
        // Re-stick as soon as the reader comes back to the bottom.
        stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
    >{props.value}</pre>
  );
}

function ToolDetails(props: { details: ApprovalLogDetails; sessionId: string; token: string | undefined }) {
  const { showDeveloperDebug } = useDeveloperDebug();
  const details = props.details;
  const rows = [
    details.input ? { label: 'Input', value: details.input } : undefined,
    details.output ? { label: 'Output', value: details.output } : undefined,
    details.errorMessage ? { label: 'Error', value: details.errorMessage } : undefined,
  ].filter((row): row is { label: string; value: string } => Boolean(row));
  const artifact = details.toolOutputArtifact;
  if (rows.length === 0 && !artifact && !details.tokenUsage && details.returnedBytes === undefined && !details.liveOutput) return null;
  return (
    <div class="log-details">
      {details.tokenUsage && (
        <ToolTokenUsageStrip usage={details.tokenUsage} contextAddedTokens={details.contextAddedTokens} returnedBytes={details.returnedBytes} />
      )}
      {showDeveloperDebug && details.requestFingerprint && (
        <div class="tool-token-usage" aria-label="Request fingerprints">
          <span class="tool-token-metric" title={details.requestFingerprint.prefixHash ? `Current request truncated to the previous request's input-item count, including current settings. Compare with previous ALL: ${details.requestFingerprint.previousAllHash}. Full PREFIX: ${details.requestFingerprint.prefixHash}` : 'First request in this model invocation; no previous prefix to compare.'}>
            <span class="tool-token-label">prefix</span>
            <span class="tool-token-value">{details.requestFingerprint.prefixHash?.slice(0, 16) ?? 'first request'}</span>
          </span>
          <span class="tool-token-metric" title={`Full SHA-256 fingerprint of canonical request body: ${details.requestFingerprint.allHash}`}>
            <span class="tool-token-label">all</span>
            <span class="tool-token-value">{details.requestFingerprint.allHash.slice(0, 16)}</span>
          </span>
          {details.requestFingerprint.prefixUnchanged !== undefined && <span class="tool-token-shared">{details.requestFingerprint.prefixUnchanged ? 'prefix unchanged' : 'prefix changed'}</span>}
        </div>
      )}
      {rows.map((row) => (
        <div class="log-detail" key={row.label}>
          <div class="log-detail-label">
            <span title={row.label === 'Output' && details.returnedBytes !== undefined ? `Tool returned ${toolTokenFmt.format(details.returnedBytes)} bytes (serialized UTF-8 response).` : undefined}>{row.label}</span>
          </div>
          <div class="log-detail-box">
            <div class="log-detail-value"><LogContent value={row.value} /></div>
            <ClipboardButton class="log-detail-copy" text={row.value} label={row.label.toLowerCase()} />
          </div>
        </div>
      ))}
      {details.liveOutput && (
        <div class="log-detail log-detail-live">
          <div class="log-detail-label">
            <span>Output</span><span class="live-tag">live</span>
          </div>
          <div class="log-detail-box">
            <div class="log-detail-value"><LiveOutput value={details.liveOutput} /></div>
            <ClipboardButton class="log-detail-copy" text={details.liveOutput} label="live output" />
          </div>
        </div>
      )}
      {artifact && (
        <div class="log-detail">
          <div class="log-detail-label">Full output</div>
          <div class="log-detail-value">
            <div class="artifact-tiles">
              <a
                class="artifact-open is-data"
                href={toolArtifactHref(props.sessionId, artifact.path, props.token)}
                target="_blank"
                rel="noopener noreferrer"
              >
                <span class="artifact-open-kind">output</span>
                <span class="artifact-open-name">{artifactName(artifact.path)}</span>
                {typeof artifact.bytes === 'number' && <span class="artifact-size">{Math.ceil(artifact.bytes / 1024)} KB</span>}
                <span class="artifact-open-hint">open</span>
              </a>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** Glyph for an operational log line, by severity. Mirrors the muted log aesthetic. */
function logLevelMarker(level: string | undefined): string {
  switch (level) {
    case 'error': return '✗';
    case 'warn': return '▲';
    case 'debug': return '·';
    case 'system': return '◆';
    default: return '›'; // info
  }
}

/** What a run's stored corrections did to it: injected, stored, and the cap. */
interface CorrectionsCounts {
  applied: number;
  active: number;
  cap: number;
}

/**
 * The numbers on a `corrections` marker. Read off the entry rather than
 * declared on ApprovalLogEntry, which is the single transport shape every part
 * type shares. Absent numbers mean a run recorded before the marker existed, and
 * the row falls back to the title the session log gave it rather than inventing
 * counts it cannot support.
 */
function correctionsCounts(entry: ApprovalLogEntry): CorrectionsCounts | undefined {
  if (entry.type !== 'corrections') return undefined;
  const { applied, active, cap } = valueAsRecord(entry);
  if (typeof applied !== 'number' || typeof active !== 'number' || typeof cap !== 'number') return undefined;
  return { applied, active, cap };
}

/**
 * The corrections row's own words: what applied, and only then what did not.
 *
 * The dormant remainder is the actionable half — those corrections are stored
 * and ranked, and had no effect on this run — so it carries the amber pill this
 * file already uses for a warning about a row, rather than a colour of its own.
 * With nothing dormant there is no second clause: "0 over the cap" is chrome.
 */
function CorrectionsSummary(props: { counts: CorrectionsCounts }) {
  const { applied, active, cap } = props.counts;
  const dormant = Math.max(active - applied, 0);
  return (
    <>
      {dormant > 0
        ? `${applied} of ${active} learnings applied`
        : `${applied} learning${applied === 1 ? '' : 's'} applied`}
      {dormant > 0 && (
        <span
          class="log-warn-badge"
          title={`Stored, but ranked below the per-run cap of ${cap}, so this run never saw them`}
        >⚠ {dormant} over the cap of {cap}</span>
      )}
    </>
  );
}

export interface PriorReview { comment: string; reviewer?: string; status?: string; fromChat?: boolean }

export function isApprovalDetails(entry: ApprovalLogEntry): boolean {
  if (entry.tool === 'await_human' || entry.type === 'approval') return true;
  const details = entry.details;
  return Boolean(details && (
    details.resumeToken ||
    details.prompt ||
    details.draft ||
    details.draftUrl ||
    details.artifactUrl ||
    details.artifactPaths?.length ||
    details.decisionStatus ||
    details.decisionComment
  ));
}

export interface LogEntryProps {
  entry: ApprovalLogEntry;
  /** Operational warnings about this tool call, nested under it instead of
   *  shown as standalone "failed" lines in the flat stream. */
  warnings?: ApprovalLogEntry[] | undefined;
  /** Tool calls a code_exec program made through the sandbox bridge. They render
   *  inside this row and only when it is expanded; collapsed, the row carries a
   *  count so the fan-out is visible without the noise. */
  nestedCalls?: ApprovalLogEntry[] | undefined;
  nestedCallsByParent?: Map<string, ApprovalLogEntry[]> | undefined;
  /** Warnings keyed by call id, so nested rows can show their own badges. */
  nestedWarnings?: Map<string, ApprovalLogEntry[]> | undefined;
  /** Reviewer expand/collapse state for every row, so nested rows honour theirs. */
  expandOverrides?: Map<string, boolean> | undefined;
  /** Nested rows that match the active filter or search. They open temporarily
   * so the reason their parent is visible is present in the rendered row. */
  forceExpandedNestedCallIds?: ReadonlySet<string> | undefined;
  /** Entry arrived over the live stream after the initial snapshot; animates in. */
  isNew?: boolean | undefined;
  /** Number of consecutive identical operational log lines collapsed into this
   *  row (>1 renders an xN badge). Undefined/1 renders no badge. */
  repeatCount?: number | undefined;
  /** Reviewer's explicit expand/collapse for this row. Undefined means "no
   *  opinion", which leaves the row on its default: open while the tool runs,
   *  closed once it finishes. */
  expanded: boolean | undefined;
  showActions: boolean;
  /** The draft composer owns this pending gate's choices. Evidence stays here. */
  hideApprovalOptions?: boolean | undefined;
  /** Last decision comment before this gate; rendered folded inside its card. */
  priorReview?: PriorReview | undefined;
  actionsDisabled: boolean;
  /** The decision currently being submitted; renders a specific pending label
   *  ("approving…") in place of the keyboard hint. */
  pendingAction?: 'approve' | 'reject' | 'comment' | null;
  /** Why the last decision did not take effect; sits directly above the buttons. */
  actionNotice?: ComponentChildren;
  /** The "What should change?" box. When given it replaces the Comment button. */
  changeBox?: ComponentChildren;
  /** The gate can no longer take a decision (answered elsewhere, expired). */
  decisionLocked?: boolean | undefined;
  /** On a view-only sub-agent page, the pending gate has no local controls —
   *  this links to the parent run where the decision is actually made. */
  parentApproveHref?: string | undefined;
  parentApproveLabel?: string | undefined;
  projectId: string | undefined;
  sessionId: string;
  token: string | undefined;
  /** Currently selected option id on an actionable pick-among-options gate.
   *  Only passed to the entry that owns the pending gate. */
  selectedChoice?: string | undefined;
  onSelectChoice?: ((id: string) => void) | undefined;
  onToggle: (id: string, expanded: boolean) => void;
  onAction: (action: 'approve' | 'reject' | 'comment') => void;
}

function LogWarnings(props: { warnings: ApprovalLogEntry[] }) {
  return (
    <div class="log-warnings">
      <div class="log-warnings-title">{props.warnings.length === 1 ? 'Warning' : `Warnings (${props.warnings.length})`}</div>
      {props.warnings.map((w) => (
        <div class="log-warning" key={w.id}>
          <div class="log-warning-line">{w.title}</div>
          {w.message && <div class="log-warning-detail"><LogContent value={w.message} /></div>}
        </div>
      ))}
    </div>
  );
}

/**
 * Human-readable chip text for a raw tool id: strip the `tools__` namespace and
 * join the remaining segments ("tools__skill_load" → "skill_load",
 * "sandbox__exec" → "sandbox · exec"). The raw id stays on the chip's tooltip.
 */
export function toolChipLabel(tool: string): string {
  const segments = tool.split('__').filter(Boolean);
  if (segments.length > 1 && segments[0] === 'tools') segments.shift();
  return segments.join(' · ');
}

function LogEntryImpl(props: LogEntryProps) {
  const { entry } = props;
  const warnings = props.warnings ?? [];
  const nestedCalls = props.nestedCalls ?? [];
  const isApprovalEntry = isApprovalDetails(entry);
  const savedArtifact = entry.details?.savedArtifact;
  const runOutcome = entry.details?.runOutcome;
  // A decided gate (an earlier round the judge or a reviewer already rejected or
  // approved) is history: its full card restates every candidate, the command
  // for each, and the critique that the judge panel above already shows. It
  // folds to its one-line verdict; the live gate stays open and is never here.
  const resolvedGate = isApprovalEntry && !props.showActions && entry.status !== 'pending'
    && Boolean(entry.details?.decisionStatus);
  // A saved-artifact row shows its tile inline; there's nothing to expand into.
  const expandable = (entry.type === 'tool' && !isApprovalEntry && !savedArtifact) || resolvedGate;
  // A delegated call has no live output of its own to watch: its body is the
  // static task and context it was handed, while what the child is actually
  // doing shows on the subagent card above. Opening it by default buries the
  // card under a wall of JSON, so it stays closed until asked for.
  const delegated = Boolean(entry.subagentSession) || entry.tool?.startsWith('subagent__') === true;
  // A running tool opens itself (its live output is the point of watching), but
  // that is a default, not a lock: the reviewer can collapse it mid-run, and a
  // row they never touched closes again when the call completes rather than
  // leaving a finished command's output wedged in the stream.
  const expanded = !expandable || (props.expanded ?? (entry.status === 'running' && !delegated));
  // The one line a folded gate keeps: what was decided, by whom.
  const resolvedGateSummary = resolvedGate && entry.details ? gateDecisionText(entry.details) : undefined;
  const storeEvent = storeToolEvent(entry, props.projectId);
  const spinning = entry.status === 'streaming' || entry.status === 'running';
  // A failed tool call must read as failure without relying on color alone.
  const failed = entry.status === 'error' || entry.status === 'failed';
  const recoveredFailure = failed && Boolean(entry.details?.recoveredByCallId);
  // Streaming prose reveals progressively (typing effect); everything else
  // renders its message as-is. The hook is a pass-through when not streaming.
  const prose = entry.type === 'text' || entry.type === 'reasoning';
  const typing = prose && entry.status === 'streaming' && Boolean(entry.message);
  const message = useSmoothText(entry.message ?? '', typing);
  // Model-declared intent phrase: promoted to the row's primary text, with the
  // tool chip demoted to trailing metadata. Rows without one keep the chip-only
  // layout, so mixed sessions (older runs, models that skip the param) align.
  const toolIntent = entry.type === 'tool' && !isApprovalEntry && entry.details?.intent
    ? entry.details.intent
    : undefined;
  const recoveryBadges = entry.type === 'tool' && (
    <>
      {entry.details?.recoversCallId && (
        <span
          class={`log-recovery-badge ${entry.status === 'completed' ? 'is-success' : failed ? 'is-failed' : 'is-active'}`}
          title={`Targets failed call ${entry.details.recoversCallId}${entry.details.recoveryInferred ? ' (inferred from recovery chain)' : ''}`}
        >{entry.status === 'completed' ? 'Recovered failed call' : failed ? 'Recovery attempt failed' : 'Recovering failed call'}</span>
      )}
      {entry.details?.recoveredByCallId && (
        <span
          class="log-recovery-badge is-success"
          title={`Recovered by call ${entry.details.recoveredByCallId}${entry.details.recoveryInferred ? ' (inferred from recovery chain)' : ''}`}
        >Recovered by later call</span>
      )}
    </>
  );
  // A corrections marker states itself in one line, so the counts are the row.
  const corrections = correctionsCounts(entry);
  // On a pick-among-options gate the approve button names the selection, so the
  // reviewer sees exactly what a click commits to.
  const selectedOptionLabel = props.showActions && props.selectedChoice
    ? entry.details?.options?.find((o) => o.id === props.selectedChoice)?.label
    : undefined;
  // A pick gate with nothing selected has nothing to approve: the agent branches
  // on the choice, so approve must wait for one. Only approve is withheld —
  // reject and comment are still valid answers to "which of these?".
  const awaitingPick = props.showActions
    && (entry.details?.options?.length ?? 0) > 0
    && !props.selectedChoice;
  // A pending gate seen from a delegated child's own page: the decision is
  // taken on the parent, so this page links there instead of restating it.
  const parkedAtParent = !props.showActions
    && Boolean(props.parentApproveHref)
    && isApprovalEntry
    && entry.status === 'pending';
  const genericToolApproval = Boolean(entry.details?.toolApproval);
  const reviewEscalation = entry.details?.reviewEscalation;

  const classes = [
    'log-item',
    entry.status ?? '',
    entry.type === 'log' ? `log-level-${entry.level ?? 'info'}` : '',
    props.showActions ? 'is-actionable' : '',
    expandable ? 'expandable' : '',
    expanded ? 'expanded' : '',
    props.isNew ? 'is-new' : '',
    entry.parentCallId ? 'is-nested-tool' : '',
    recoveredFailure ? 'is-recovered' : '',
  ].filter(Boolean).join(' ');

  const toggle = () => {
    if (expandable) props.onToggle(entry.id, !expanded);
  };

  // A delegated call names its child rather than its tool id.
  const delegateRow = entry.subagentSession
    ? {
      name: entry.subagentSession.agent.name || entry.subagentSession.agent.id,
      status: delegateStatusWord(entry.subagentSession),
      tone: delegateStatusTone(entry.subagentSession),
    }
    : undefined;

  // What the row cost, on the right in muted text: the calls a Code Mode
  // program fanned out into, and how long a delegated child ran.
  const headMeta = [
    nestedCalls.length > 0
      ? `${nestedCalls.length} ${nestedCalls.length === 1 ? 'call' : 'calls'}`
      : undefined,
    entry.subagentSession?.durationMs !== undefined
      ? `${formatSessionDuration(entry.subagentSession.durationMs)} active`
      : undefined,
  ].filter((part): part is string => Boolean(part));

  const header = (
    <>
      <span class="log-time">{formatLogTime(entry.time)}</span>
      <span
        class="log-marker"
        {...(spinning
          ? {}
          : entry.type === 'log'
            ? { 'aria-label': `${entry.level ?? 'info'} log`, title: entry.level ?? 'info', role: 'img' }
            : { 'aria-hidden': 'true' })}
      >{spinning ? <span class="log-spinner" aria-label="streaming" /> : (entry.type === 'compaction' ? '⇲' : entry.type === 'learning' ? '✦' : entry.type === 'corrections' ? '✧' : entry.type === 'verify' ? (entry.status === 'completed' ? '✓' : '⚖') : entry.type === 'error' ? '✗' : entry.type === 'reasoning' ? '✻' : entry.type === 'log' ? logLevelMarker(entry.level) : recoveredFailure ? '↻' : failed ? '✗' : entry.type === 'tool' && entry.status === 'completed' ? '✓' : '⋮')}</span>
      <span class="log-title">
        {corrections
          ? <CorrectionsSummary counts={corrections} />
          : delegateRow
            ? (
              // A sub-agent is a log row like any other, plus a branch icon:
              // its name, that it is delegated, and how it ended. The raw tool
              // id ("subagent · research") said none of those.
              <>
                <span class="log-intent" title={delegateRow.name}>{delegateRow.name}</span>
                <span class="log-tool has-intent log-delegate-tag">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M6 3v12" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="6" r="3" /><path d="M18 9a9 9 0 0 1-9 9" />
                  </svg>
                  subagent
                </span>
                <span class={`log-delegate-status is-${delegateRow.tone}`}>
                  <span class="session-status-dot" aria-hidden="true" />
                  {delegateRow.status}
                </span>
              </>
            )
          : entry.type === 'tool' && entry.tool && !isApprovalEntry
            ? (
              <>
                {toolIntent && <span class="log-intent" title={toolIntent}>{toolIntent}</span>}
                {/* The tool's name, in plain grey text. It used to be a bordered
                    pill that read as a control and out-shouted the sentence the
                    agent wrote beside it. */}
                <span class={`log-tool${toolIntent ? ' has-intent' : ''}`} title={entry.title} aria-label={entry.title}>{toolChipLabel(entry.tool)}</span>
              </>
            )
            : entry.title}
        {resolvedGateSummary && !expanded && (
          <span class="log-gate-summary">{resolvedGateSummary}</span>
        )}
        {recoveryBadges}
        {props.repeatCount !== undefined && props.repeatCount > 1 && (
          <span class="log-count-badge">×{props.repeatCount}</span>
        )}
        {warnings.length > 0 && (
          <span class="log-warn-badge" title={`${warnings.length} warning${warnings.length === 1 ? '' : 's'} about this tool call`}>⚠ {warnings.length}</span>
        )}
        {/* Right-aligned, muted: how much work the row stands for. The chevron
            after it is the only expand affordance; the row itself is the
            click target, so there is no "show" badge to hunt for. */}
        {headMeta.length > 0 && <span class="log-head-meta">{headMeta.join(' · ')}</span>}
        {expandable && (
          <span class="log-chevron" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="9 6 15 12 9 18" />
            </svg>
          </span>
        )}
      </span>
    </>
  );

  return (
    <li
      id={`log-${entry.id}`}
      class={classes}
      data-log-id={entry.id}
      data-log-type={entry.type}
      onClick={(event) => {
        // The header button supplies the semantic keyboard control. Keep the
        // existing row-click affordance for pointer users without turning this
        // list item into an interactive container around nested rows.
        const target = event.target as Element;
        if (target.closest('a') || target.closest('button')) return;
        // Expanded details are reading/copying surfaces. A click also fires
        // after dragging a text selection, so leave collapsing to the header.
        if (expanded && target.closest('.log-main')) return;
        toggle();
      }}
    >
      {expandable ? (
        <button class="log-head log-expand-toggle" type="button" aria-expanded={expanded} onClick={toggle}>
          {header}
        </button>
      ) : <div class="log-head">{header}</div>}
      <div class="log-main">
        {/* The sub-agent card carries status + a link to the child run, so keep
            it visible even when the row is collapsed; only the tool input/output
            below stays behind the expand toggle. */}
        {entry.subagentSession && <SubagentCard session={entry.subagentSession} expanded={expanded} {...(props.projectId && { projectId: props.projectId })} />}
        {savedArtifact && <SavedArtifactCard artifact={savedArtifact} sessionId={props.sessionId} token={props.token} />}
        <div class="log-content">
          {/* Inside the fold, not above it: the card at the top of the page
              already leads with this exact headline and body, and a second
              full-size copy in the log made the page say its answer twice. */}
          {runOutcome && <RunOutcomeCard outcome={runOutcome} />}
          {storeEvent && <StoreEventBlock event={storeEvent} />}
          {entry.details && (isApprovalEntry
            ? parkedAtParent
              // The decision is the parent's. Copying the whole gate onto a
              // page that cannot answer it gives the reader a wall of draft
              // to read and no way to act; the row and its link to the parent
              // are the whole story here.
              ? null
              : <ApprovalDetailCard
                details={entry.details}
                hideOptions={props.hideApprovalOptions}
                priorReview={props.priorReview}
                entryId={entry.id}
                sessionId={props.sessionId}
                token={props.token}
                selectedChoice={props.selectedChoice}
                onSelectChoice={props.showActions ? props.onSelectChoice : undefined}
                />
            : <ToolDetails details={entry.details} sessionId={props.sessionId} token={props.token} />)}
          {/* The counts are the whole corrections row; anything the session log
              also wrote about them would restate the line above. */}
          {entry.verify?.candidates && entry.verify.candidates.length > 0
            ? <CandidateVerdictList candidates={entry.verify.candidates} />
            : message && !corrections && !storeEvent && !entry.subagentSession && <LogContent value={message} forceMarkdown={prose} streaming={typing} />}
          {warnings.length > 0 && <LogWarnings warnings={warnings} />}
        </div>
        {nestedCalls.length > 0 && expanded && (
          <ul class="log-nested-calls" role="list" onClick={(event) => event.stopPropagation()}>
            {nestedCalls.map((call) => (
              <LogEntry
                key={call.id}
                entry={call}
                nestedCalls={call.callId ? props.nestedCallsByParent?.get(call.callId) : undefined}
                nestedCallsByParent={props.nestedCallsByParent}
                nestedWarnings={props.nestedWarnings}
                expandOverrides={props.expandOverrides}
                forceExpandedNestedCallIds={props.forceExpandedNestedCallIds}
                warnings={call.callId ? props.nestedWarnings?.get(call.callId) : undefined}
                expanded={props.forceExpandedNestedCallIds?.has(call.id) ? true : props.expandOverrides?.get(call.id)}
                showActions={false}
                actionsDisabled
                projectId={props.projectId}
                sessionId={props.sessionId}
                token={props.token}
                onToggle={props.onToggle}
                onAction={() => undefined}
              />
            ))}
          </ul>
        )}
        {props.showActions && (
          <div class="log-actions" data-actions-row>
            {!props.actionsDisabled && props.actionNotice}
            {!props.actionsDisabled && props.changeBox}
            {props.actionsDisabled ? (
              // No role="status": this mounts inside the role="log" list and the
              // page's persistent notice announces the same event; a third live
              // region would make screen readers repeat it.
              <span class="log-actions-pending">
                <span class="btn-spinner" aria-hidden="true" />
                {props.pendingAction === 'approve' ? 'approving…' : props.pendingAction === 'reject' ? 'rejecting…' : props.pendingAction === 'comment' ? 'sending comment…' : 'submitting decision…'}
              </span>
            ) : reviewEscalation ? (
              <div class="log-actions-hint">
                Automated review still blocks this draft. Guide another revision or stop.
                <span class="log-actions-hint-kbd"> <span class="kbd">esc</span> stop <span class="kbd">c</span> revise</span>
              </div>
            ) : awaitingPick ? (
              // An explanation, not a shortcut list, so it must survive on touch
              // where the keyboard hints are hidden; only the keys are wrapped.
              <div class="log-actions-hint log-actions-awaiting-pick">
                Pick an option above to approve.
                <span class="log-actions-hint-kbd"> <span class="kbd">esc</span> reject <span class="kbd">c</span> comment</span>
              </div>
            ) : (
              <div class="log-actions-hint log-actions-hint-kbd">
                <span class="kbd">⌘⏎</span> approve <span class="kbd">esc</span> reject{!genericToolApproval && <> <span class="kbd">c</span> {props.changeBox ? 'change' : 'comment'}</>}
              </div>
            )}
            {/* Least to most committing, left to right: Approve is the last
                thing under the cursor and the last thing keyboard focus lands
                on, so neither reaches it by accident. */}
            <div class="log-actions-buttons">
              {!genericToolApproval && !props.changeBox && <button disabled={props.actionsDisabled || props.decisionLocked} title={reviewEscalation ? 'Guide revision (c)' : 'Comment (c)'} onClick={() => props.onAction('comment')}>{reviewEscalation ? 'Guide revision' : 'Comment'}</button>}
              <button class="danger" disabled={props.actionsDisabled || props.decisionLocked} title={reviewEscalation ? 'Stop (Esc)' : 'Reject (Esc)'} onClick={() => props.onAction('reject')}>{reviewEscalation ? 'Stop' : 'Reject'}</button>
              {!reviewEscalation && (
                <button
                  class="primary"
                  disabled={props.actionsDisabled || props.decisionLocked || awaitingPick}
                  title={awaitingPick ? 'Pick one of the options above first' : 'Approve (⌘⏎)'}
                  onClick={() => props.onAction('approve')}
                >
                  {selectedOptionLabel ? <>Approve<span class="approve-choice-label">“{selectedOptionLabel}”</span></> : 'Approve'}
                </button>
              )}
            </div>
          </div>
        )}
        {parkedAtParent && (
          // One line, not a second action bar: the card at the top of this
          // page already offers the button to the parent, and two primary
          // calls to the same action is the page asking twice.
          <p class="log-parent-note">
            The decision is made on <a href={props.parentApproveHref}>{props.parentApproveLabel ?? 'the parent run'}</a>.
          </p>
        )}
      </div>
    </li>
  );
}

/** Re-render only when the entry content or interactive surface changes. */
const warningsSignature = (warnings: ApprovalLogEntry[] | undefined): string =>
  (warnings ?? []).map(logEntrySignature).join('|');
/** Nested rows re-render when any of them changes, or when the reviewer
 *  toggles one of them; the parent's own expand flag is compared separately. */
const nestedSignature = (props: LogEntryProps): string =>
  (props.nestedCalls ?? [])
    .map((call) => `${logEntrySignature(call)}:${props.expandOverrides?.get(call.id) ?? ''}:${props.forceExpandedNestedCallIds?.has(call.id) ?? false}:${warningsSignature(call.callId ? props.nestedWarnings?.get(call.callId) : undefined)}`)
    .join('|');

/** Keep a mounted parent in sync when a nested-only search or error match
 * changes which child must be temporarily opened. */
export const logEntryPropsEqual = (prev: LogEntryProps, next: LogEntryProps): boolean =>
  prev.nestedCallsByParent === next.nestedCallsByParent &&
  logEntrySignature(prev.entry) === logEntrySignature(next.entry) &&
  warningsSignature(prev.warnings) === warningsSignature(next.warnings) &&
  nestedSignature(prev) === nestedSignature(next) &&
  prev.isNew === next.isNew &&
  prev.repeatCount === next.repeatCount &&
  prev.expanded === next.expanded &&
  prev.showActions === next.showActions &&
  prev.hideApprovalOptions === next.hideApprovalOptions &&
  prev.actionsDisabled === next.actionsDisabled &&
  prev.pendingAction === next.pendingAction &&
  prev.actionNotice === next.actionNotice &&
  prev.changeBox === next.changeBox &&
  prev.decisionLocked === next.decisionLocked &&
  prev.parentApproveHref === next.parentApproveHref &&
  prev.parentApproveLabel === next.parentApproveLabel &&
  prev.projectId === next.projectId &&
  prev.sessionId === next.sessionId &&
  prev.token === next.token &&
  prev.selectedChoice === next.selectedChoice
;

export const LogEntry = memo(LogEntryImpl, logEntryPropsEqual);
