import { describe, expect, it } from 'bun:test';
import { GO_KEYS, goHint, goKeyFor, isTypingTarget, nextRowIndex, pageHasOwnListKeys } from '../src/cli/serve/web/lib/shortcuts';

describe('Dashboard single-key shortcuts', () => {
  it('gives every page one go-to key, and no key twice', () => {
    const keys = GO_KEYS.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(GO_KEYS.map((entry) => entry.href)).toEqual(['/', '/agents', '/sessions', '/results', '/schedules', '/stores', '/approvals', '/settings']);
  });

  it('reads the second key of the chord whatever its case', () => {
    expect(goKeyFor('a')?.href).toBe('/agents');
    expect(goKeyFor('A')?.href).toBe('/agents');
    expect(goKeyFor('x')).toBeUndefined();
  });

  it('writes the chord for a tooltip', () => {
    expect(goHint('/schedules')).toBe('G then C');
    expect(goHint('/nowhere')).toBeUndefined();
  });

  it('steps through a list and stops at its ends', () => {
    expect(nextRowIndex(-1, 1, 3)).toBe(0);
    expect(nextRowIndex(-1, -1, 3)).toBe(2);
    expect(nextRowIndex(0, 1, 3)).toBe(1);
    expect(nextRowIndex(2, 1, 3)).toBeUndefined();
    expect(nextRowIndex(0, -1, 3)).toBeUndefined();
    expect(nextRowIndex(-1, 1, 0)).toBeUndefined();
  });

  it('leaves j and k to the pages that already use them', () => {
    expect(pageHasOwnListKeys('/sessions')).toBe(true);
    expect(pageHasOwnListKeys('/sessions/abc')).toBe(true);
    expect(pageHasOwnListKeys('/approvals')).toBe(true);
    expect(pageHasOwnListKeys('/agents')).toBe(false);
  });

  it('stays out of the way while someone is typing', () => {
    expect(isTypingTarget({ tagName: 'INPUT' } as unknown as EventTarget)).toBe(true);
    expect(isTypingTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(isTypingTarget({ tagName: 'A' } as unknown as EventTarget)).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});
