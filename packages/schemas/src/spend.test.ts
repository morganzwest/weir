import { describe, expect, it } from 'vitest';
import {
  addDays,
  createSpendAlertSchema,
  dayInTimeZone,
  daysInRange,
  formatMicroPenceAsPounds,
  monthStart,
  parseSpendView,
  SPEND_COPY,
  spendAlertConditionIssues,
  spendAlertConditionText,
  spendAlertPeriod,
  spendAlertReached,
  updateSpendAlertSchema,
} from './spend';

const WS = 'ws_01jf0000000000000000000000';
const AG = 'ag_01jf0000000000000000000000';

describe('days in the organisation time zone', () => {
  it('reads the calendar day in the zone, not in UTC', () => {
    const lateEvening = new Date('2026-12-08T23:30:00.000Z');
    expect(dayInTimeZone(lateEvening, 'Europe/London')).toBe('2026-12-08');
    expect(dayInTimeZone(lateEvening, 'Europe/Berlin')).toBe('2026-12-09');
    expect(dayInTimeZone(lateEvening, 'America/Los_Angeles')).toBe('2026-12-08');
    expect(dayInTimeZone(new Date('2026-07-01T23:30:00.000Z'), 'Europe/London')).toBe('2026-07-02');
  });

  it('counts an unknown zone in UTC', () => {
    expect(dayInTimeZone(new Date('2026-12-08T23:30:00.000Z'), 'Not/AZone')).toBe('2026-12-08');
  });

  it('moves across month and year ends and lists the days of a range', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(daysInRange('2026-12-30', '2027-01-02')).toEqual([
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
    ]);
    expect(daysInRange('2026-12-02', '2026-12-01')).toEqual([]);
    expect(monthStart('2026-12-08')).toBe('2026-12-01');
  });
});

describe('parseSpendView', () => {
  it('reads the range and workspace, defaulting anything unreadable', () => {
    expect(parseSpendView({ range: '90', workspace: WS })).toEqual({ days: 90, workspaceId: WS });
    expect(parseSpendView({})).toEqual({ days: 30, workspaceId: null });
    expect(parseSpendView({ range: '7', workspace: 'ws_nope' })).toEqual({
      days: 30,
      workspaceId: null,
    });
    expect(parseSpendView({ range: ['90'], workspace: [WS] })).toEqual({
      days: 30,
      workspaceId: null,
    });
  });
});

describe('createSpendAlertSchema', () => {
  it('accepts a daily or monthly amount for a workspace or an agent, dropping a stray percentage', () => {
    expect(
      createSpendAlertSchema.parse({
        workspaceId: WS,
        kind: 'daily',
        thresholdPence: 5000,
        percent: 80,
      }),
    ).toEqual({
      workspaceId: WS,
      agentId: null,
      kind: 'daily',
      thresholdPence: 5000,
      percent: null,
    });
    expect(
      createSpendAlertSchema.parse({
        workspaceId: WS,
        agentId: AG,
        kind: 'monthly',
        thresholdPence: 80_000,
      }),
    ).toMatchObject({ agentId: AG, kind: 'monthly', thresholdPence: 80_000, percent: null });
  });

  it('accepts a share of an agent’s daily budget, dropping a stray amount', () => {
    expect(
      createSpendAlertSchema.parse({
        workspaceId: WS,
        agentId: AG,
        kind: 'budget_percent',
        percent: 80,
        thresholdPence: 10,
      }),
    ).toEqual({
      workspaceId: WS,
      agentId: AG,
      kind: 'budget_percent',
      thresholdPence: null,
      percent: 80,
    });
  });

  it('names the field to fix', () => {
    const issues = (input: unknown) =>
      createSpendAlertSchema
        .safeParse(input)
        .error?.issues.map((i) => [i.path.join('.'), i.message]);
    expect(issues({ workspaceId: WS, kind: 'daily' })).toEqual([
      ['thresholdPence', SPEND_COPY.amount],
    ]);
    expect(issues({ workspaceId: WS, kind: 'daily', thresholdPence: 0 })).toEqual([
      ['thresholdPence', SPEND_COPY.amount],
    ]);
    expect(issues({ workspaceId: WS, kind: 'monthly', thresholdPence: 100_000_001 })).toEqual([
      ['thresholdPence', SPEND_COPY.amount],
    ]);
    expect(issues({ workspaceId: WS, kind: 'budget_percent', percent: 80 })).toEqual([
      ['agentId', SPEND_COPY.percentNeedsAgent],
    ]);
    expect(issues({ workspaceId: WS, agentId: AG, kind: 'budget_percent', percent: 101 })).toEqual([
      ['percent', SPEND_COPY.percent],
    ]);
    expect(issues({ workspaceId: WS, agentId: AG, kind: 'budget_percent' })).toEqual([
      ['percent', SPEND_COPY.percent],
    ]);
  });

  it('refuses unknown fields and IDs of the wrong kind', () => {
    expect(
      createSpendAlertSchema.safeParse({ workspaceId: AG, kind: 'daily', thresholdPence: 1 })
        .success,
    ).toBe(false);
    expect(
      createSpendAlertSchema.safeParse({
        workspaceId: WS,
        kind: 'daily',
        thresholdPence: 1,
        status: 'paused',
      }).success,
    ).toBe(false);
  });
});

describe('updateSpendAlertSchema', () => {
  it('takes the condition only, normalised; the service checks it against the rule’s agent', () => {
    expect(
      updateSpendAlertSchema.parse({ kind: 'budget_percent', percent: 90, thresholdPence: 5 }),
    ).toEqual({
      kind: 'budget_percent',
      percent: 90,
      thresholdPence: null,
    });
    expect(
      updateSpendAlertSchema.safeParse({ workspaceId: WS, kind: 'daily', thresholdPence: 1 })
        .success,
    ).toBe(false);
    expect(
      spendAlertConditionIssues({
        agentId: null,
        kind: 'budget_percent',
        percent: 90,
        thresholdPence: null,
      }),
    ).toEqual([{ path: 'agentId', message: SPEND_COPY.percentNeedsAgent }]);
    expect(
      spendAlertConditionIssues({
        agentId: AG,
        kind: 'budget_percent',
        percent: 90,
        thresholdPence: null,
      }),
    ).toEqual([]);
  });
});

describe('spend alert conditions', () => {
  it('says what the rule waits for', () => {
    expect(spendAlertConditionText({ kind: 'daily', thresholdPence: 5000, percent: null })).toBe(
      'Daily spend reaches £50.00',
    );
    expect(
      spendAlertConditionText({ kind: 'monthly', thresholdPence: 123_456, percent: null }),
    ).toBe('Monthly spend reaches £1,234.56');
    expect(
      spendAlertConditionText({ kind: 'budget_percent', thresholdPence: null, percent: 80 }),
    ).toBe('Spend today reaches 80% of the daily budget');
  });

  it('fires once a day for daily amounts and budget shares, once a month for monthly amounts', () => {
    expect(spendAlertPeriod('daily', '2026-12-08')).toBe('2026-12-08');
    expect(spendAlertPeriod('budget_percent', '2026-12-08')).toBe('2026-12-08');
    expect(spendAlertPeriod('monthly', '2026-12-08')).toBe('2026-12');
  });

  it('is reached at exactly the amount, in micro-pence', () => {
    const daily = { kind: 'daily', thresholdPence: 5000, percent: null } as const;
    expect(spendAlertReached(daily, 5000 * 1_000_000 - 1, null)).toBe(false);
    expect(spendAlertReached(daily, 5000 * 1_000_000, null)).toBe(true);
  });

  it('is reached at the share of the agent’s budget, never without a budget', () => {
    const share = { kind: 'budget_percent', thresholdPence: null, percent: 80 } as const;
    // £10.00 budget: 80% is £8.00.
    expect(spendAlertReached(share, 799 * 1_000_000, 1000)).toBe(false);
    expect(spendAlertReached(share, 800 * 1_000_000, 1000)).toBe(true);
    expect(spendAlertReached(share, 900 * 1_000_000, null)).toBe(false);
    expect(spendAlertReached(share, 900 * 1_000_000, 0)).toBe(false);
  });

  it('shows micro-pence as pounds rounded to the penny', () => {
    expect(formatMicroPenceAsPounds(1_234_567_890)).toBe('£12.35');
    expect(formatMicroPenceAsPounds(0)).toBe('£0.00');
  });
});
