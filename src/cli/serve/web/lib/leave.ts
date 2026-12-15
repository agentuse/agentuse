const LEAVE_MS = 180;

/**
 * Collapses a row out of its list, then calls `done`, which is expected to
 * remove it. Where the browser cannot animate, or the person asked for less
 * motion, `done` runs at once. If the row is still there afterwards (the
 * removal was rolled back), it is simply back at full height.
 */
export function leave(row: Element | null | undefined, done: () => void): void {
  const node = row as HTMLElement | null | undefined;
  const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!node || typeof node.animate !== 'function' || reduced) {
    done();
    return;
  }
  const height = `${node.getBoundingClientRect().height}px`;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    node.style.overflow = '';
    done();
  };
  node.style.overflow = 'hidden';
  const animation = node.animate(
    [
      { height, minHeight: height, opacity: 1 },
      { height: '0px', minHeight: '0px', paddingTop: '0px', paddingBottom: '0px', opacity: 0 },
    ],
    { duration: LEAVE_MS, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)' },
  );
  animation.onfinish = finish;
  animation.oncancel = finish;
}
