import { describe, expect, it } from 'vitest';
import { type SpendNames, type SpendRow, summariseSpend } from './spend-summary';

const WS_A = 'ws_a';
const WS_B = 'ws_b';

function row(patch: Partial<SpendRow>): SpendRow {
  return {
    workspaceId: WS_A,
    day: '2026-12-01',
    agentId: 'ag_1',
    source: 'turn',
    provider: 'anthropic',
    model: 'claude-haiku-5-5',
    calls: 1,
    tokensIn: 100,
    tokensOut: 20,
    costMicroPence: 1_000_000,
    ...patch,
  };
}

const names: SpendNames = {
  workspaces: new Map([
    [WS_A, { name: 'Guest services', archived: false }],
    [WS_B, { name: 'Maintenance', archived: false }],
    ['ws_old', { name: 'Old', archived: true }],
  ]),
  agents: new Map([
    ['ag_1', { name: 'Concierge', deleted: false }],
    ['ag_2', { name: 'Triage', deleted: false }],
    ['ag_3', { name: 'Retired', deleted: true }],
  ]),
};

const base = {
  names,
  days: 30 as const,
  from: '2026-11-30',
  to: '2026-12-02',
  timeZone: 'Europe/London',
  workspaceId: null,
};

describe('summariseSpend (D-283)', () => {
  it('totals cost and tokens, and splits agent turns from flow agent steps', () => {
    const summary = summariseSpend({
      ...base,
      rows: [
        row({ calls: 3, costMicroPence: 3_000_000, tokensIn: 300, tokensOut: 60 }),
        row({ source: 'step', calls: 2, costMicroPence: 500_000, tokensIn: 50, tokensOut: 5 }),
      ],
    });
    expect(summary.totals).toEqual({
      costMicroPence: 3_500_000,
      tokensIn: 350,
      tokensOut: 65,
      turns: { calls: 3, costMicroPence: 3_000_000 },
      steps: { calls: 2, costMicroPence: 500_000 },
    });
  });

  it('lists every day of the range, with no spend as zero', () => {
    const summary = summariseSpend({ ...base, rows: [row({ day: '2026-12-01' })] });
    expect(summary.daily.map((d) => [d.day, d.costMicroPence])).toEqual([
      ['2026-11-30', 0],
      ['2026-12-01', 1_000_000],
      ['2026-12-02', 0],
    ]);
  });

  it('leaves out rows outside the range and, when filtered, other workspaces', () => {
    const rows = [
      row({ day: '2026-11-29' }),
      row({ day: '2026-12-03' }),
      row({ workspaceId: WS_B, agentId: 'ag_2', costMicroPence: 7 }),
      row({ costMicroPence: 5 }),
    ];
    expect(summariseSpend({ ...base, rows }).totals.costMicroPence).toBe(12);
    const one = summariseSpend({ ...base, rows, workspaceId: WS_A });
    expect(one.totals.costMicroPence).toBe(5);
    expect(one.byWorkspace.map((w) => w.id)).toEqual([WS_A]);
  });

  it('splits the bars by workspace across the organisation and by agent within one', () => {
    const rows = [
      row({ costMicroPence: 2 }),
      row({ workspaceId: WS_B, agentId: 'ag_2', costMicroPence: 5 }),
      row({ agentId: 'ag_3', costMicroPence: 1 }),
    ];
    const all = summariseSpend({ ...base, rows });
    expect(all.seriesBy).toBe('workspace');
    expect(all.series).toEqual([
      { key: 's0', label: 'Maintenance', other: false },
      { key: 's1', label: 'Guest services', other: false },
    ]);
    expect(all.daily[1]?.series).toEqual([5, 3]);
    const one = summariseSpend({ ...base, rows, workspaceId: WS_A });
    expect(one.seriesBy).toBe('agent');
    expect(one.series.map((s) => s.label)).toEqual(['Concierge', 'Retired']);
    expect(one.daily[1]?.series).toEqual([2, 1]);
  });

  it('names at most four series, summing the rest as other', () => {
    const rows = Array.from({ length: 7 }, (_, i) =>
      row({ agentId: `ag_x${i}`, costMicroPence: 100 - i }),
    );
    const summary = summariseSpend({ ...base, rows, workspaceId: WS_A });
    expect(summary.series.map((s) => s.label)).toEqual([
      'Unknown agent',
      'Unknown agent',
      'Unknown agent',
      'Unknown agent',
      'Other agents',
    ]);
    expect(summary.daily[1]?.series).toEqual([100, 99, 98, 97, 96 + 95 + 94]);
    expect(summary.series.map((s) => s.other)).toEqual([false, false, false, false, true]);
    const exactlyFour = summariseSpend({ ...base, rows: rows.slice(0, 4), workspaceId: WS_A });
    expect(exactlyFour.series.map((s) => s.label)).not.toContain('Other agents');
    const five = summariseSpend({ ...base, rows: rows.slice(0, 5), workspaceId: WS_A });
    expect(five.series.at(-1)).toEqual({ key: 's4', label: 'Other agents', other: true });
    expect(five.daily[1]?.series).toEqual([100, 99, 98, 97, 96]);
  });

  it('ranks top agents by cost and marks deleted ones', () => {
    const summary = summariseSpend({
      ...base,
      rows: [
        row({ agentId: 'ag_1', calls: 2, costMicroPence: 10 }),
        row({ agentId: 'ag_1', source: 'step', calls: 4, costMicroPence: 5 }),
        row({ agentId: 'ag_3', costMicroPence: 40 }),
      ],
    });
    expect(
      summary.topAgents.map((a) => [a.name, a.turns, a.steps, a.costMicroPence, a.deleted]),
    ).toEqual([
      ['Retired', 1, 0, 40, true],
      ['Concierge', 2, 4, 15, false],
    ]);
    expect(summary.topAgents[0]?.workspaceName).toBe('Guest services');
  });

  it('groups cost by provider and model', () => {
    const summary = summariseSpend({
      ...base,
      rows: [
        row({ costMicroPence: 3 }),
        row({ day: '2026-12-02', costMicroPence: 4 }),
        row({ provider: 'openai', model: 'gpt-5', costMicroPence: 9, calls: 2 }),
      ],
    });
    expect(summary.models.map((m) => [m.provider, m.model, m.calls, m.costMicroPence])).toEqual([
      ['openai', 'gpt-5', 2, 9],
      ['anthropic', 'claude-haiku-5-5', 2, 7],
    ]);
  });

  it('lists live workspaces before archived ones for the filter', () => {
    const summary = summariseSpend({ ...base, rows: [] });
    expect(summary.workspaces.map((w) => w.name)).toEqual(['Guest services', 'Maintenance', 'Old']);
    expect(summary.series).toEqual([]);
    expect(summary.topAgents).toEqual([]);
  });
});
