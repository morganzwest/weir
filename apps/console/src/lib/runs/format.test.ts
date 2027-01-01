import { describe, expect, it } from 'vitest';
import {
  agentCallCount,
  formatCost,
  formatCostCell,
  formatDuration,
  formatFlowDuration,
  formatSla,
  formatSpan,
  formatWholeDuration,
  ganttBar,
  NODE_CATEGORY_CLASS,
  NODE_TYPES_UI,
  retryCopy,
  retryRepeatsCopy,
  runDurationMs,
  stepDot,
  stepsKpi,
  waitTimeoutCopy,
} from './format';

const T0 = Date.parse('2026-12-05T10:00:00.000Z');
const iso = (ms: number) => new Date(T0 + ms).toISOString();

describe('formatDuration (prototype fmtDur)', () => {
  it('formats like the prototype', () => {
    expect(formatDuration(null)).toBe('–');
    expect(formatDuration(640)).toBe('640ms');
    expect(formatDuration(4_250)).toBe('4.2s');
    expect(formatDuration(192_000)).toBe('3m 12s');
    expect(formatDuration(7_500_000)).toBe('2h 5m');
    expect(formatDuration(-5)).toBe('0ms');
  });
});

describe('money from micro-pence (D-99)', () => {
  it('shows four decimals of pounds, and a dash for nothing spent', () => {
    expect(formatCost(1_230_000)).toBe('£0.0123');
    expect(formatCost(0)).toBe('£0.0000');
    expect(formatCost(12_345_600_000_000)).toBe('£123,456.0000');
    expect(formatCostCell(0)).toBe('–');
    expect(formatCostCell(50_000_000)).toBe('£0.5000');
  });
});

describe('runDurationMs', () => {
  it('is null while queued, ticks while active and stops at the end', () => {
    expect(runDurationMs({ startedAt: null, endedAt: null }, T0)).toBeNull();
    expect(runDurationMs({ startedAt: iso(0), endedAt: null }, T0 + 5_000)).toBe(5_000);
    expect(runDurationMs({ startedAt: iso(0), endedAt: iso(2_000) }, T0 + 9_000)).toBe(2_000);
  });
});

describe('ganttBar', () => {
  const run = { startedAt: iso(0), createdAt: iso(0), endedAt: iso(10_000) };

  it('places a step by its offset and duration over the run span', () => {
    expect(ganttBar({ startedAt: iso(2_000), endedAt: iso(5_000) }, run, T0)).toEqual({
      left: 20,
      width: 30,
    });
  });

  it('keeps a very short step visible and an open step running to now', () => {
    expect(ganttBar({ startedAt: iso(9_990), endedAt: iso(9_991) }, run, T0)).toEqual({
      left: 99,
      width: 1,
    });
    const active = { ...run, endedAt: null };
    expect(ganttBar({ startedAt: iso(5_000), endedAt: null }, active, T0 + 20_000)).toEqual({
      left: 25,
      width: 75,
    });
  });

  it('never leaves the track for odd clocks', () => {
    const bar = ganttBar({ startedAt: iso(-5_000), endedAt: iso(50_000) }, run, T0);
    expect(bar.left).toBe(0);
    expect(bar.width).toBe(100);
  });
});

describe('copy helpers', () => {
  it('formats spans and flow durations for alerts', () => {
    expect(formatSpan(45_000)).toBe('45 s');
    expect(formatSpan(12 * 60_000)).toBe('12 min');
    expect(formatSpan(125 * 60_000)).toBe('2 h 5 min');
    expect(formatSpan(3 * 86_400_000)).toBe('3 d');
    expect(formatFlowDuration('PT15M')).toBe('15 min');
    expect(formatFlowDuration('4h')).toBe('4 h');
    expect(formatFlowDuration(null)).toBeNull();
  });

  it('says when a wait times out', () => {
    expect(waitTimeoutCopy(iso(90_000), T0)).toBe('Times out in 1m 30s.');
    expect(waitTimeoutCopy(iso(0), T0 + 1)).toBe('Timing out now.');
    expect(waitTimeoutCopy(null, T0)).toBeNull();
  });

  it('words SLAs as the prototype does and live spans in whole units', () => {
    expect(formatSla('PT15M')).toBe('15 min');
    expect(formatSla('4h')).toBe('4 hours');
    expect(formatSla('PT1H')).toBe('1 hour');
    expect(formatSla('2d')).toBe('2 days');
    expect(formatSla('90m')).toBe('90 min');
    expect(formatSla('90s')).toBe('1m 30s');
    expect(formatSla(null)).toBeNull();
    expect(formatWholeDuration(42_900)).toBe('42s');
    expect(formatWholeDuration((11 * 60 + 48) * 60_000 + 5_000)).toBe('11h 48m');
  });

  it('says when a retrying step tries again', () => {
    expect(retryCopy(iso(12_400), T0)).toBe('Retrying in 12s');
    expect(retryCopy(iso(0), T0 + 1)).toBe('Retrying now');
    expect(retryCopy(null, T0)).toBeNull();
  });

  it('warns that a retry can repeat side effects only when the failed step has them', () => {
    const done = { type: 'http', status: 'completed' } as const;
    expect(retryRepeatsCopy([done, { type: 'http', status: 'failed' }])).toMatch(
      /new idempotency key.*can happen again/,
    );
    expect(retryRepeatsCopy([done, { type: 'condition', status: 'failed' }])).toBeNull();
    expect(retryRepeatsCopy([done])).toBeNull();
  });

  it('counts model calls across agent steps for the tokens KPI', () => {
    expect(agentCallCount([{ agent: null }, { agent: { calls: 3 } }, { agent: {} }])).toBe(4);
    expect(agentCallCount([])).toBe(0);
  });

  it('counts completed steps for the KPI', () => {
    expect(stepsKpi([{ status: 'completed' }, { status: 'failed' }, { status: 'completed' }])).toBe(
      '2 completed of 3',
    );
  });

  it('has a label, icon and colour for every node type and a dot for every step status', () => {
    for (const type of Object.values(NODE_TYPES_UI)) {
      expect(type.label).not.toBe('');
      expect(NODE_CATEGORY_CLASS[type.category]).toMatch(/^bg-node-/);
    }
    expect(stepDot('running').spin).toBe(true);
    expect(stepDot('failed').className).toContain('text-danger');
  });
});
