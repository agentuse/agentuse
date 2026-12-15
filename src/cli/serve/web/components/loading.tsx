const SKELETON_WIDTHS = [42, 58, 36, 64, 48, 54];

/**
 * Shared loading indicator, announced to screen readers as a status.
 *
 * With `rows` it draws that many grey placeholder rows in the shape of a
 * list, for a page whose list is on its way: the page keeps its shape instead
 * of flashing a spinner. Without it, a small spinner beside the label;
 * `wrapClass` picks the container class so the indicator inherits each
 * surface's existing spacing (`empty`, `notice`, `palette-empty`, …).
 */
export function Loading(props: { label: string; wrapClass?: string; rows?: number }) {
  if (props.rows) {
    return (
      <div class="skeleton" role="status" aria-label={props.label}>
        {Array.from({ length: props.rows }, (_, index) => (
          <div class="skeleton-row" key={index} aria-hidden="true">
            <span class="skeleton-dot" />
            <span class="skeleton-bar" style={{ width: `${SKELETON_WIDTHS[index % SKELETON_WIDTHS.length]}%` }} />
            <span class="skeleton-bar is-short" />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div class={`${props.wrapClass ?? 'empty'} loading`} role="status">
      <span class="loading-spinner" aria-hidden="true" />
      <span>{props.label}</span>
    </div>
  );
}
