import { describe, expect, it } from 'bun:test';
import { metricChange } from '../src/cli/serve/web/routes/results';

describe('Results page change against the span before', () => {
  it('reads a first number as new and an empty row as the same', () => {
    expect(metricChange(4, undefined)).toEqual({ text: 'new', tone: 'up' });
    expect(metricChange(4, 0)).toEqual({ text: 'new', tone: 'up' });
    expect(metricChange(0, undefined)).toEqual({ text: 'same', tone: 'flat' });
  });

  it('gives the rounded percent up or down', () => {
    expect(metricChange(15, 10)).toEqual({ text: '↑ 50%', tone: 'up' });
    expect(metricChange(5, 10)).toEqual({ text: '↓ 50%', tone: 'down' });
    expect(metricChange(10, 10)).toEqual({ text: 'same', tone: 'flat' });
  });
});
