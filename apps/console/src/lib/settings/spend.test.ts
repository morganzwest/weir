import { describe, expect, it } from 'vitest';
import {
  countLabel,
  dayLabel,
  dayTick,
  parsePercent,
  parsePounds,
  penceInput,
  poundsLabel,
  poundsTick,
  spendViewHref,
} from './spend';

describe('spend formatting (D-283, D-284)', () => {
  it('shows micro-pence as pounds', () => {
    expect(poundsLabel(123_456_000_000)).toBe('£1,234.56');
    expect(poundsLabel(4_500_000)).toBe('£0.05');
    expect(poundsLabel(0)).toBe('£0.00');
  });

  it('labels axes, days and counts (en-GB compact numbers are lower case)', () => {
    expect(poundsTick(0)).toBe('£0');
    expect(poundsTick(2.5)).toBe('£2.5');
    expect(poundsTick(40)).toBe('£40');
    expect(poundsTick(1500)).toBe('£1.5k');
    expect(dayTick('2026-12-08')).toBe('8 Dec');
    expect(dayLabel('2026-12-08')).toBe('Tue 8 Dec 2026');
    expect(countLabel(4210)).toBe('4,210');
    expect(countLabel(18_640_000)).toBe('18.6m');
  });

  it('reads amounts typed as pounds', () => {
    expect(parsePounds('50')).toBe(5000);
    expect(parsePounds(' £1,250.5 ')).toBe(125_050);
    expect(parsePounds('0.01')).toBe(1);
    expect(parsePounds('1000000')).toBe(100_000_000);
    for (const bad of ['', '0', '0.001', '-5', '1e3', '£', '1000000.01', 'ten']) {
      expect(parsePounds(bad)).toBeNull();
    }
    expect(penceInput(5000)).toBe('50.00');
    expect(penceInput(null)).toBe('');
  });

  it('reads percentages from 1 to 100', () => {
    expect(parsePercent('80')).toBe(80);
    expect(parsePercent('80%')).toBe(80);
    for (const bad of ['0', '101', '7.5', '', 'all']) expect(parsePercent(bad)).toBeNull();
  });

  it('keeps the default range out of the URL', () => {
    const base = '/nqg/ws_1/settings/billing';
    // D-338: spend is the Model spend tab of Billing and usage, so every link names it.
    expect(spendViewHref(base, { days: 30, workspaceId: null })).toBe(`${base}?view=spend`);
    expect(spendViewHref(base, { days: 90, workspaceId: 'ws_2' })).toBe(
      `${base}?view=spend&range=90&workspace=ws_2`,
    );
  });
});
