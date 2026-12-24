import { describe, expect, it } from 'vitest';
import { createFakeClock } from './fake-clock';

describe('createFakeClock', () => {
  it('starts at a fixed default time and does not move on its own', () => {
    const clock = createFakeClock();
    expect(clock.now().toISOString()).toBe('2026-01-01T09:00:00.000Z');
    expect(clock.nowMs()).toBe(Date.parse('2026-01-01T09:00:00.000Z'));
    expect(clock.now().getTime()).toBe(clock.now().getTime());
  });

  it('starts at the given time', () => {
    expect(createFakeClock('2026-06-01T00:00:00Z').now().toISOString()).toBe(
      '2026-06-01T00:00:00.000Z',
    );
    expect(createFakeClock(0).nowMs()).toBe(0);
  });

  it('advances by the given number of milliseconds', () => {
    const clock = createFakeClock(1_000);
    clock.advance(250);
    clock.advance(0);
    expect(clock.nowMs()).toBe(1_250);
  });

  it('jumps to an absolute time', () => {
    const clock = createFakeClock(5_000);
    clock.set(new Date(1_000));
    expect(clock.nowMs()).toBe(1_000);
  });

  it('returns a copy so callers cannot change the clock by mutating a Date', () => {
    const clock = createFakeClock(1_000);
    clock.now().setTime(9_999);
    expect(clock.nowMs()).toBe(1_000);
  });

  it('rejects going backwards with advance and invalid times', () => {
    const clock = createFakeClock();
    expect(() => clock.advance(-1)).toThrow(RangeError);
    expect(() => clock.advance(Number.NaN)).toThrow(RangeError);
    expect(() => clock.set('not a date')).toThrow(RangeError);
    expect(() => createFakeClock('not a date')).toThrow(RangeError);
  });
});
