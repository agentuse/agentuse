import { describe, expect, it } from 'bun:test';
import { cronToHuman } from '../src/scheduler/scheduler';

describe('A schedule in a few words', () => {
  it('names every hour a schedule fires at, not only the first', () => {
    expect(cronToHuman('0 9 * * *')).toBe('Daily 9am');
    expect(cronToHuman('0 8,12,16,20 * * *')).toBe('Daily 8am, 12pm, 4pm, 8pm');
    expect(cronToHuman('20 9,13,16 * * 1-5')).toBe('Weekdays 9:20am, 1:20pm, 4:20pm');
  });

  it('reads day ranges and lists as days', () => {
    expect(cronToHuman('0 8 * * 1-5')).toBe('Weekdays 8am');
    expect(cronToHuman('0 8,14 * * 1,2,3,4,5')).toBe('Weekdays 8am, 2pm');
    expect(cronToHuman('0 8 * * 1,3')).toBe('Mon, Wed 8am');
    expect(cronToHuman('0 8 * * 2-4')).toBe('Tue–Thu 8am');
    expect(cronToHuman('0 10 * * 0,6')).toBe('Weekends 10am');
  });

  it('reads repeating intervals, on and off the hour', () => {
    expect(cronToHuman('0 */2 * * *')).toBe('Every 2h');
    expect(cronToHuman('10 */6 * * *')).toBe('Every 6h at :10');
    expect(cronToHuman('*/15 * * * *')).toBe('Every 15m');
  });

  it('keeps the expression when no pattern fits', () => {
    expect(cronToHuman('0 9 1 * *')).toBe('0 9 1 * *');
    expect(cronToHuman('0 9-17 * * *')).toBe('0 9-17 * * *');
  });
});
