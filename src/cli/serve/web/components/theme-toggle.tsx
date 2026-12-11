import { useTheme, type ThemePref } from '../hooks/use-theme';
import { SegmentedControl, type SegmentOption } from './settings-layout';

const OPTIONS: Array<SegmentOption<ThemePref>> = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
];

export function ThemeToggle() {
  const { pref, setPref } = useTheme();
  return <SegmentedControl label="Theme" value={pref} options={OPTIONS} onChange={setPref} />;
}
