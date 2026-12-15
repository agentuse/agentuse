import { describe, expect, it } from 'bun:test';
import { leave } from '../src/cli/serve/web/lib/leave';

function fakeRow() {
  const animation: { onfinish: (() => void) | null; oncancel: (() => void) | null } = { onfinish: null, oncancel: null };
  const row = {
    style: { overflow: '' },
    getBoundingClientRect: () => ({ height: 46 }),
    animate: () => animation,
  };
  return { row: row as unknown as Element, style: row.style, animation };
}

describe('A row leaving its list', () => {
  it('removes the row only once it has closed', () => {
    const { row, style, animation } = fakeRow();
    let removed = 0;
    leave(row, () => { removed += 1; });
    expect(removed).toBe(0);
    expect(style.overflow).toBe('hidden');
    animation.onfinish?.();
    expect(removed).toBe(1);
    expect(style.overflow).toBe('');
  });

  it('removes the row once, even when the animation is cut short too', () => {
    const { row, animation } = fakeRow();
    let removed = 0;
    leave(row, () => { removed += 1; });
    animation.oncancel?.();
    animation.onfinish?.();
    expect(removed).toBe(1);
  });

  it('removes the row at once where nothing can animate', () => {
    let removed = 0;
    leave(null, () => { removed += 1; });
    leave({} as unknown as Element, () => { removed += 1; });
    expect(removed).toBe(2);
  });
});
