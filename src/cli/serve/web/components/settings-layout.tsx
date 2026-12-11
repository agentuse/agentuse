import type { ComponentChildren } from 'preact';

export function SettingsGroup(props: { title: string; children: ComponentChildren }) {
  return (
    <section class="settings-group">
      <h2 class="settings-group-title">{props.title}</h2>
      {props.children}
    </section>
  );
}

export function SettingsRow(props: { label: string; hint?: string; children?: ComponentChildren }) {
  return (
    <div class="settings-row">
      <div class="settings-row-text">
        <div class="settings-row-label">{props.label}</div>
        {props.hint && <div class="settings-row-hint">{props.hint}</div>}
      </div>
      {props.children && <div class="settings-row-control">{props.children}</div>}
    </div>
  );
}

export interface SegmentOption<Value extends string> {
  value: Value;
  label: string;
}

/** A small set of choices shown side by side, the picked one raised. */
export function SegmentedControl<Value extends string>(props: {
  label: string;
  value: Value;
  options: Array<SegmentOption<Value>>;
  onChange: (value: Value) => void;
}) {
  return (
    <span class="seg-switch" role="group" aria-label={props.label}>
      {props.options.map((option) => (
        <button key={option.value} type="button" aria-pressed={props.value === option.value} onClick={() => props.onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </span>
  );
}
