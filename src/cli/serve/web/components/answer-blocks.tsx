import { diffBlockPatch, type AnswerBlock, type CalloutTone } from '../../../../shared/answer-blocks';
import { DiffContent, InlineMarkdown, LogContent } from './content';
import { CopyButton } from './copy-button';

/**
 * Draws the at-a-glance blocks an agent composed for its report or an approval
 * gate. The agent sends data (src/shared/answer-blocks.ts); every block looks
 * the same here no matter which agent or model wrote it.
 */
export function AnswerBlocks(props: { blocks: AnswerBlock[] | undefined; label?: string }) {
  const blocks = props.blocks ?? [];
  if (blocks.length === 0) return null;
  return (
    <div class="answer-blocks" {...(props.label ? { role: 'group', 'aria-label': props.label } : {})}>
      {blocks.map((block, i) => <Block key={i} block={block} />)}
    </div>
  );
}

const CALLOUT_ICON: Record<CalloutTone, string> = { info: 'i', good: '✓', warn: '!', bad: '×' };

function Title(props: { text: string | undefined }) {
  return props.text ? <h4 class="ab-title">{props.text}</h4> : null;
}

function Block({ block: b }: { block: AnswerBlock }) {
  switch (b.type) {
    case 'text':
      return (
        <section class="ab-text">
          <Title text={b.title} />
          <LogContent value={b.body} forceMarkdown />
        </section>
      );
    case 'stats':
      return (
        <div class={`ab-stats n${b.items.length}`}>
          {b.items.map((s, i) => (
            <div key={i} class="ab-stat">
              <div class="ab-stat-value">
                {s.was && <s aria-label={`was ${s.was}`}>{s.was}</s>}
                <span>{s.value}</span>
                {s.change && <em class={s.tone ? `is-${s.tone}` : undefined}>{s.change}</em>}
              </div>
              <div class="ab-stat-label">{s.label}</div>
            </div>
          ))}
        </div>
      );
    case 'bars': {
      const max = Math.max(...b.items.map((it) => it.value), 0) || 1;
      return (
        <section>
          <Title text={b.title} />
          <ul class="ab-bars">
            {b.items.map((it, i) => (
              <li key={i} class={it.highlight ? 'is-highlight' : undefined}>
                <span class="ab-bar-label">{it.label}</span>
                <span class="ab-bar-track" aria-hidden="true"><span style={{ width: `${Math.max(2, (it.value / max) * 100)}%` }} /></span>
                <span class="ab-bar-value">{it.display ?? it.value.toLocaleString('en-US')}</span>
              </li>
            ))}
          </ul>
        </section>
      );
    }
    case 'items':
      return (
        <ul class="ab-items">
          {b.items.map((it, i) => (
            <li key={i} class={it.recommended ? 'is-recommended' : undefined}>
              <strong>{it.title}</strong>
              {it.text && <span><InlineMarkdown value={it.text} /></span>}
              {it.recommended && <span class="ab-pill">Recommended</span>}
            </li>
          ))}
        </ul>
      );
    case 'facts':
      return (
        <dl class="ab-facts">
          {b.items.map((it, i) => (
            <div key={i}>
              <dt>{it.label}</dt>
              <dd><InlineMarkdown value={it.value} /></dd>
            </div>
          ))}
        </dl>
      );
    case 'timeline':
      return (
        <section>
          <Title text={b.title} />
          <ol class="ab-timeline">
            {b.items.map((it, i) => (
              <li key={i}>
                <span><InlineMarkdown value={it.text} /></span>
                {it.when && <small>{it.when}</small>}
              </li>
            ))}
          </ol>
        </section>
      );
    case 'callout':
      return (
        <div class={`ab-callout is-${b.tone}`} role={b.tone === 'bad' || b.tone === 'warn' ? 'note' : undefined}>
          <span class="ab-callout-icon" aria-hidden="true">{CALLOUT_ICON[b.tone]}</span>
          <div>
            <strong>{b.title}</strong>
            {b.text && <span><InlineMarkdown value={b.text} /></span>}
          </div>
        </div>
      );
    case 'links':
      return (
        <ul class="ab-links">
          {b.items.map((it) => (
            <li key={it.url}>
              <a href={it.url} target="_blank" rel="noopener noreferrer">
                <strong>{it.label}</strong>
                <span>{it.note ?? hostOf(it.url)}</span>
              </a>
            </li>
          ))}
        </ul>
      );
    case 'copy':
      return (
        <ul class="ab-copy">
          {b.items.map((it, i) => (
            <li key={i}>
              {it.label && <span class="ab-copy-label">{it.label}</span>}
              <span class="ab-copy-value">{it.value}</span>
              <CopyButton text={it.value} label={it.label ?? it.value} />
            </li>
          ))}
        </ul>
      );
    case 'table':
      return (
        <section>
          <Title text={b.title} />
          <div class="ab-table-wrap">
            <table class="ab-table">
              <thead><tr>{b.columns.map((c, i) => <th key={i} scope="col">{c}</th>)}</tr></thead>
              <tbody>
                {b.rows.map((row, i) => (
                  <tr key={i}>{row.map((c, j) => <td key={j} class={isNumeric(c) ? 'is-num' : undefined}><InlineMarkdown value={c} /></td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      );
    case 'diff':
      return (
        <section class="ab-diff">
          <Title text={b.title} />
          <DiffContent patch={diffBlockPatch(b)} />
          {b.note && <p class="ab-diff-note"><InlineMarkdown value={b.note} /></p>}
        </section>
      );
  }
}

function isNumeric(text: string): boolean {
  return /^[-+]?[$€£]?\d[\d,.]*\s?%?$/.test(text.trim());
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
