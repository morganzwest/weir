import { describe, expect, it } from 'vitest';
import {
  barWidth,
  changeText,
  durationTone,
  feedTone,
  formatRate,
  formatSeconds,
  formatSpend,
  formatWait,
  orderWidgets,
  overviewProblems,
  packSpans,
  parseOverviewView,
  parseRangeValue,
  rangeCaption,
  spendTone,
  successChange,
  successTone,
  syncErrorText,
  VIEW_WIDGETS,
} from './dashboard';

const NOW = Date.parse('2026-12-05T15:40:00.000Z');

const input = {
  base: '/acme/ws_1',
  now: NOW,
  flows: [],
  integrations: [],
  knowledge: [],
  approvals: { pending: 0, oldestAt: null },
  handoffs: { open: 0, oldestAt: null },
};

describe('Overview dashboard (D-312)', () => {
  it('reads the view and range from the URL, with defaults', () => {
    expect(parseOverviewView('finance')).toBe('finance');
    expect(parseOverviewView('custom')).toBe('operations');
    expect(parseRangeValue('7d')).toBe('7d');
    expect(parseRangeValue(['7d'])).toBe('today');
    expect(rangeCaption('today')).toBe('Today, hourly');
    expect(rangeCaption('7d')).toBe('Last 7 days, daily');
  });

  it('puts widgets with problems first, keeps the hero first and drops hidden ones', () => {
    const order = orderWidgets(
      'operations',
      new Set(['integrations', 'knowledge']),
      new Set(['jev']),
    );
    expect(order[0]).toBe('hero');
    expect(order.slice(1, 3)).toEqual(['integrations', 'knowledge']);
    expect(order).not.toContain('jev');
    expect(order).toHaveLength(VIEW_WIDGETS.operations.length - 1);
    expect(orderWidgets('finance', new Set())).toEqual([...VIEW_WIDGETS.finance]);
    expect(orderWidgets('finance', new Set(['ledger']))[0]).toBe('ledger');
  });

  it('packs widgets into full rows of 12 columns', () => {
    expect(packSpans(['flowHealth', 'recentRuns'])).toEqual([7, 5]);
    expect(packSpans(['guardrails', 'ledger', 'traffic'])).toEqual([4, 4, 4]);
    // 7 + 4 does not leave room for 6: the 4 widens to 5, and the lone 6 to 12.
    expect(packSpans(['flowHealth', 'integrations', 'knowledge'])).toEqual([7, 5, 12]);
    expect(packSpans([])).toEqual([]);
  });

  it('formats rates, waits, durations and spend', () => {
    expect(formatRate(null)).toBe('–');
    expect(formatRate(0.973)).toBe('97.3%');
    expect(formatRate(1)).toBe('100%');
    expect(formatRate(0.891, 0)).toBe('89%');
    expect(formatWait(20_000)).toBe('under a minute');
    expect(formatWait(12 * 60_000)).toBe('12 min');
    expect(formatWait(112 * 60_000)).toBe('1 h 52 min');
    expect(formatWait(120 * 60_000)).toBe('2 h');
    expect(formatWait(51 * 60 * 60_000)).toBe('2 d 3 h');
    expect(formatSeconds(null)).toBe('–');
    expect(formatSeconds(8_400)).toBe('8 s');
    expect(formatSeconds(108_000)).toBe('1 m 48 s');
    expect(formatSpend(342_000_000)).toBe('£3.42');
  });

  it('tints KPIs only when unhealthy', () => {
    expect(successTone(null)).toBe('default');
    expect(successTone(0.96)).toBe('default');
    expect(successTone(0.89)).toBe('danger');
    expect(durationTone(90_000, 60_000)).toBe('warning');
    expect(durationTone(70_000, 60_000)).toBe('default');
    expect(durationTone(null, 60_000)).toBe('default');
    expect(spendTone(342_000_000, 1_000)).toBe('default');
    expect(spendTone(800_000_000, 1_000)).toBe('warning');
    expect(spendTone(1_000_000_000, 1_000)).toBe('danger');
    expect(spendTone(5, 0)).toBe('default');
  });

  it('describes changes in words', () => {
    expect(changeText(114, 100, 'the 15 minutes before')).toBe('↑ 14% on the 15 minutes before');
    expect(changeText(5, 0, 'yesterday')).toBe('New on yesterday');
    expect(changeText(0, 0, 'yesterday')).toBe('No change on yesterday');
    expect(successChange(0.89, 0.97, 'Today')).toBe('↓ 8 pts on today (97%)');
    expect(successChange(null, 0.97, 'Today')).toBe('No runs finished this hour');
    expect(successChange(0.97, 0.97, 'Today')).toBe('Level with today (97%)');
  });

  it('shows no strips when nothing is wrong', () => {
    expect(overviewProblems(input)).toEqual([]);
  });

  it('reports a failing flow with its step and error', () => {
    const strips = overviewProblems({
      ...input,
      flows: [
        {
          id: 'flw_1',
          name: 'Contractor dispatch',
          status: 'failing',
          finishedHour: 8,
          failedHour: 6,
          failingStep: { name: 'Create work order', error: 'The PMS returned 503.' },
        },
        {
          id: 'flw_2',
          name: 'Refund request',
          status: 'failing',
          finishedHour: 2,
          failedHour: 2,
          failingStep: null,
        },
      ],
    });
    expect(strips).toEqual([
      {
        key: 'flow:flw_1',
        tone: 'danger',
        title: 'Contractor dispatch failing.',
        detail:
          '6 of 8 runs in the last hour failed at Create work order: The PMS returned 503. 1 more failing.',
        href: '/acme/ws_1/flows/flw_1',
        action: 'Open flow',
      },
    ]);
  });

  it('reports sources and integrations in error, then people waiting', () => {
    const strips = overviewProblems({
      ...input,
      integrations: [{ id: 'mcp_1', kind: 'mcp', name: 'PMS', health: 'error' }],
      knowledge: [
        {
          id: 'ks_1',
          name: 'SharePoint policies',
          health: 'error',
          syncError: 'auth_failed',
          lastSyncedAt: null,
        },
      ],
      approvals: { pending: 4, oldestAt: new Date(NOW - 112 * 60_000).toISOString() },
      handoffs: { open: 2, oldestAt: new Date(NOW - 25 * 60_000).toISOString() },
    });
    expect(strips.map((s) => s.tone)).toEqual(['warning', 'approval']);
    expect(strips[0]).toMatchObject({
      title: 'SharePoint policies sync stopped:',
      detail: 'the sign-in expired or was revoked. 1 more in error.',
      href: '/acme/ws_1/knowledge',
      action: 'Reconnect',
    });
    expect(strips[1]).toMatchObject({
      title: '6 need a person:',
      detail: '4 approvals and 2 hand-offs. Oldest has waited 1 h 52 min.',
      href: '/acme/ws_1/approvals',
    });
    const one = overviewProblems({ ...input, handoffs: { open: 1, oldestAt: null } });
    expect(one[0]).toMatchObject({
      title: '1 needs a person:',
      detail: '1 hand-off.',
      href: '/acme/ws_1/handoffs',
    });
  });

  it('maps sync codes, feed tones and bar widths', () => {
    expect(syncErrorText('unavailable')).toBe('SharePoint did not answer');
    expect(syncErrorText(null)).toBe('the last sync failed');
    expect(feedTone('run.failed')).toBe('danger');
    expect(feedTone('approval.requested')).toBe('warning');
    expect(feedTone('agent.replied')).toBe('agent');
    expect(feedTone('event.accepted')).toBe('default');
    expect(barWidth(5, 10)).toBe(50);
    expect(barWidth(5, 0)).toBe(0);
    expect(barWidth(20, 10)).toBe(100);
  });
});
