import { describe, expect, it } from 'vitest';
import {
  DELAY_COPY,
  type DelayExpression,
  MAX_DURATION_MS,
  normaliseDelay,
  normaliseDuration,
  parseDelay,
  parseDelayTarget,
  parseDuration,
  resolveDelay,
  startOfDayInZone,
} from './flow-delay';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe('parseDuration (D-11 forms 1 and 2)', () => {
  it.each([
    ['P3D', 3 * DAY, 'P3D'],
    ['PT15M', 15 * MIN, 'PT15M'],
    ['P1DT2H', DAY + 2 * HOUR, 'P1DT2H'],
    ['PT1H30M15S', HOUR + 30 * MIN + 15_000, 'PT1H30M15S'],
    ['PT90M', 90 * MIN, 'PT90M'],
    ['15m', 15 * MIN, 'PT15M'],
    ['2h', 2 * HOUR, 'PT2H'],
    ['36h', 36 * HOUR, 'PT36H'],
    ['3d', 3 * DAY, 'P3D'],
    ['45s', 45_000, 'PT45S'],
    [' 15m ', 15 * MIN, 'PT15M'],
    ['365d', 365 * DAY, 'P365D'],
  ])('reads %s', (src, ms, iso) => {
    expect(parseDuration(src)).toEqual({ ok: true, duration: { ms, iso } });
  });

  it.each([
    ['', 'empty'],
    ['P', 'is not a duration'],
    ['PT', 'is not a duration'],
    ['P1DT', 'is not a duration'],
    ['15', 'is not a duration'],
    ['15 m', 'is not a duration'],
    ['15min', 'is not a duration'],
    ['1.5h', 'is not a duration'],
    ['-5m', 'is not a duration'],
    ['p3d', 'is not a duration'],
    ['PT1.5H', 'is not a duration'],
    ['P1W', 'years, months and weeks are not supported'],
    ['P1M', 'years, months and weeks are not supported'],
    ['P1Y2D', 'years, months and weeks are not supported'],
    ['0m', 'longer than zero'],
    ['PT0S', 'longer than zero'],
    ['366d', 'the longest duration is 365 days'],
    ['P365DT1S', 'the longest duration is 365 days'],
    ['99999999999999999999d', 'the longest duration is 365 days'],
  ])('refuses "%s"', (src, detail) => {
    const parsed = parseDuration(src);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.detail).toContain(detail);
  });

  it('normalises shorthand and leaves bad input alone', () => {
    expect(normaliseDuration('15m')).toBe('PT15M');
    expect(normaliseDuration('PT4H')).toBe('PT4H');
    expect(normaliseDuration('15 min')).toBe('15 min');
  });

  it('caps at 365 days', () => {
    expect(MAX_DURATION_MS).toBe(365 * DAY);
  });
});

describe('parseDelay (D-11 form 3)', () => {
  it('reads a duration', () => {
    expect(parseDelay('15m')).toEqual({
      ok: true,
      delay: { kind: 'duration', duration: { ms: 15 * MIN, iso: 'PT15M' } },
    });
  });

  it('reads until with a negative offset', () => {
    const parsed = parseDelay('until {{ steps["Enrich booking"].arrival }} - 3d');
    expect(parsed).toEqual({
      ok: true,
      delay: {
        kind: 'until',
        path: { root: 'steps', segments: ['Enrich booking', 'arrival'] },
        offsetMs: -3 * DAY,
        canonical: 'until {{ steps["Enrich booking"].arrival }} - P3D',
      },
    });
  });

  it('reads until with a positive ISO offset and without spaces', () => {
    const parsed = parseDelay('until {{event.data.arrival}}+PT2H');
    expect(parsed.ok && parsed.delay).toMatchObject({ kind: 'until', offsetMs: 2 * HOUR });
    expect(parsed.ok && parsed.delay.kind === 'until' && parsed.delay.canonical).toBe(
      'until {{ event.data.arrival }} + PT2H',
    );
  });

  it('reads until without an offset', () => {
    const parsed = parseDelay('until {{ event.data.arrival }}');
    expect(parsed.ok && parsed.delay).toMatchObject({ kind: 'until', offsetMs: 0 });
  });

  it.each([
    ['until arrival - 3d', 'put the date path in {{ }}'],
    ['Until {{ event.data.arrival }}', 'write until {{ path }}'],
    ['until {{ event.data.arrival', 'is not closed'],
    ['until {{ arrival }} - 3d', 'paths start with event, steps or run'],
    ['until {{ event.data.a + 1 }}', 'must hold a single path'],
    ['until {{ event.data.arrival }} 3d', 'expected + or -'],
    ['until {{ event.data.arrival }} - 3 days', 'is not a duration'],
    ['until {{ event.data.arrival }} - 400d', 'the longest duration is 365 days'],
    ['soon', 'is not a duration'],
  ])('refuses "%s"', (src, detail) => {
    const parsed = parseDelay(src);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.detail).toContain(detail);
  });

  it('normalises for storage', () => {
    expect(normaliseDelay('2h')).toBe('PT2H');
    expect(normaliseDelay('until {{event.data.arrival}} -3d')).toBe(
      'until {{ event.data.arrival }} - P3D',
    );
    expect(normaliseDelay('until arrival - 3d')).toBe('until arrival - 3d');
  });
});

describe('startOfDayInZone', () => {
  it('uses the organisation time zone, including summer time', () => {
    expect(startOfDayInZone(2026, 12, 12, 'Europe/London').toISOString()).toBe(
      '2026-12-12T00:00:00.000Z',
    );
    expect(startOfDayInZone(2026, 7, 1, 'Europe/London').toISOString()).toBe(
      '2026-06-30T23:00:00.000Z',
    );
    expect(startOfDayInZone(2026, 6, 1, 'Asia/Kolkata').toISOString()).toBe(
      '2026-05-31T18:30:00.000Z',
    );
  });

  it('takes the first instant after a daylight saving gap at midnight', () => {
    // Chile moves clocks from 00:00 to 01:00 on 6 September 2026.
    expect(startOfDayInZone(2026, 9, 6, 'America/Santiago').toISOString()).toBe(
      '2026-09-06T04:00:00.000Z',
    );
  });

  it('takes the single midnight when clocks go back at midnight', () => {
    expect(startOfDayInZone(2026, 4, 5, 'America/Santiago').toISOString()).toBe(
      '2026-04-05T04:00:00.000Z',
    );
  });
});

describe('parseDelayTarget', () => {
  it.each([
    ['2026-12-12', '2026-12-12T00:00:00.000Z'],
    ['2026-07-01', '2026-06-30T23:00:00.000Z'],
    ['2026-12-12T15:00:00Z', '2026-12-12T15:00:00.000Z'],
    ['2026-12-12T15:00+01:00', '2026-12-12T14:00:00.000Z'],
    ['2026-12-12T15:00:30.250-05:30', '2026-12-12T20:30:30.250Z'],
  ])('reads %s', (value, iso) => {
    expect(parseDelayTarget(value, 'Europe/London')?.toISOString()).toBe(iso);
  });

  it.each([
    ['2026-02-30'],
    ['2026-13-01'],
    ['2026-12-12T15:00'],
    ['2026-12-12T25:00Z'],
    ['2026-12-12T15:00+24:00'],
    ['12/12/2026'],
    ['tomorrow'],
    [''],
  ])('refuses %s', (value) => {
    expect(parseDelayTarget(value, 'Europe/London')).toBeNull();
  });

  it('refuses non-strings', () => {
    expect(parseDelayTarget(1_765_000_000_000, 'UTC')).toBeNull();
    expect(parseDelayTarget(null, 'UTC')).toBeNull();
    expect(parseDelayTarget({ date: '2026-12-12' }, 'UTC')).toBeNull();
  });
});

describe('resolveDelay', () => {
  const now = new Date('2026-12-05T10:00:00.000Z');
  const options = { now, timeZone: 'Europe/London' };
  const parse = (src: string): DelayExpression => {
    const parsed = parseDelay(src);
    if (!parsed.ok) throw new Error(parsed.detail);
    return parsed.delay;
  };
  const ctx = (arrival: unknown) => ({ steps: { 'Enrich booking': { arrival } } });
  const welcome = parse('until {{ steps["Enrich booking"].arrival }} - 3d');

  it('counts a duration from now', () => {
    expect(resolveDelay(parse('15m'), {}, options)).toEqual({
      ok: true,
      until: '2026-12-05T10:15:00.000Z',
      past: false,
    });
  });

  it('wakes three days before arrival at midnight in the organisation time zone', () => {
    expect(resolveDelay(welcome, ctx('2026-12-12'), options)).toEqual({
      ok: true,
      until: '2026-12-09T00:00:00.000Z',
      past: false,
    });
  });

  it('continues at once when the target is in the past', () => {
    expect(resolveDelay(welcome, ctx('2026-12-07'), options)).toEqual({
      ok: true,
      until: now.toISOString(),
      past: true,
    });
    expect(DELAY_COPY.pastTarget).toBe('Delay target is in the past; continuing.');
  });

  it('treats a target equal to now as past', () => {
    const at = parse('until {{ event.data.at }}');
    expect(resolveDelay(at, { event: { data: { at: now.toISOString() } } }, options)).toMatchObject(
      { past: true },
    );
  });

  it('fails without a usable target', () => {
    const invalid = { ok: false, error: 'Delay target is not a valid date.' };
    expect(resolveDelay(welcome, ctx('next week'), options)).toEqual(invalid);
    expect(resolveDelay(welcome, ctx(null), options)).toEqual(invalid);
    expect(resolveDelay(welcome, {}, options)).toEqual(invalid);
  });

  it('fails a target more than 365 days away', () => {
    expect(resolveDelay(welcome, ctx('2028-01-10'), options)).toEqual({
      ok: false,
      error: 'Delay target is more than 365 days away.',
    });
  });
});
