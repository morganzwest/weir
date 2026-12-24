import { describe, expect, it } from 'vitest';
import { answerConfidences } from './insights';
import {
  busiestIndex,
  confidenceHistogram,
  flowHealthStatus,
  integrationHealth,
  knowledgeHealth,
  mean,
  parseOverviewRange,
  sortFlowHealth,
  sortIntegrations,
  successShare,
} from './shape';

const counts = {
  runs: 10,
  succeeded: 9,
  failed: 1,
  waiting: 0,
  finishedHour: 0,
  failedHour: 0,
};

describe('Overview shaping (D-312)', () => {
  it('reads the range, falling back to today', () => {
    expect(parseOverviewRange('7d')).toBe('7d');
    expect(parseOverviewRange('24h')).toBe('24h');
    expect(parseOverviewRange('year')).toBe('today');
    expect(parseOverviewRange(undefined)).toBe('today');
  });

  it('calls a flow failing, waiting, healthy or idle', () => {
    expect(flowHealthStatus({ ...counts, finishedHour: 8, failedHour: 6 })).toBe('failing');
    // 4 of 5 succeeded is exactly 80%: not failing.
    expect(flowHealthStatus({ ...counts, finishedHour: 5, failedHour: 1 })).toBe('healthy');
    expect(flowHealthStatus({ ...counts, finishedHour: 5, failedHour: 2, waiting: 1 })).toBe(
      'failing',
    );
    expect(flowHealthStatus({ ...counts, waiting: 2 })).toBe('waiting');
    expect(flowHealthStatus({ ...counts, runs: 0, succeeded: 0, failed: 0 })).toBe('idle');
    expect(flowHealthStatus(counts)).toBe('healthy');
  });

  it('sorts flows problems first, then busiest, then by name', () => {
    const rows = [
      { id: 'f1', name: 'B', status: 'healthy' as const, runs: 5 },
      { id: 'f2', name: 'A', status: 'healthy' as const, runs: 5 },
      { id: 'f3', name: 'C', status: 'idle' as const, runs: 0 },
      { id: 'f4', name: 'D', status: 'waiting' as const, runs: 1 },
      { id: 'f5', name: 'E', status: 'failing' as const, runs: 2 },
      { id: 'f6', name: 'F', status: 'healthy' as const, runs: 50 },
    ];
    expect(sortFlowHealth(rows).map((r) => r.id)).toEqual(['f5', 'f4', 'f6', 'f2', 'f1', 'f3']);
  });

  it('computes the success share of finished runs (D-69)', () => {
    expect(successShare(0, 0)).toBeNull();
    expect(successShare(3, 1)).toBe(0.75);
  });

  it('reads integration and knowledge health, problems first', () => {
    expect(integrationHealth('mcp', 'failed')).toBe('error');
    expect(integrationHealth('mcp', 'connected')).toBe('ok');
    expect(integrationHealth('mcp', 'untested')).toBe('untested');
    expect(integrationHealth('hubspot', 'active')).toBe('ok');
    expect(integrationHealth('hubspot', 'paused')).toBe('paused');
    expect(integrationHealth('provider', 'connected')).toBe('ok');
    expect(integrationHealth('provider', 'disconnected')).toBe('error');
    expect(integrationHealth('teams', 'unknown')).toBe('degraded');
    const sorted = sortIntegrations([
      { name: 'b', health: 'ok' as const },
      { name: 'a', health: 'ok' as const },
      { name: 'z', health: 'error' as const },
    ]);
    expect(sorted.map((r) => r.name)).toEqual(['z', 'a', 'b']);
    expect(knowledgeHealth('indexed', 'failed')).toBe('error');
    expect(knowledgeHealth('failed', null)).toBe('error');
    expect(knowledgeHealth('connected', 'syncing')).toBe('syncing');
    expect(knowledgeHealth('indexing', null)).toBe('syncing');
    expect(knowledgeHealth('indexed', 'idle')).toBe('ok');
  });

  it('bins confidences from 50% to 100% and ignores bad values', () => {
    const bins = confidenceHistogram([0.2, 0.5, 0.54, 0.55, 0.91, 0.95, 1, Number.NaN, 1.2, -1]);
    expect(bins).toHaveLength(10);
    expect(bins[0]).toBe(3); // 0.2 (clamped), 0.5, 0.54
    expect(bins[1]).toBe(1); // 0.55
    expect(bins[8]).toBe(1); // 0.91
    expect(bins[9]).toBe(2); // 0.95 and 1
    expect(bins.reduce((n, b) => n + b, 0)).toBe(7);
  });

  it('reads confidences out of a Jev answers object', () => {
    expect(
      answerConfidences({
        a: { type: 'noul', noul: 0.9, confidence: 0.9 },
        b: { type: 'choice', choice: 'x', confidence: 0.7 },
        c: { type: 'score', score: 2 },
        d: 'nope',
      }),
    ).toEqual([0.9, 0.7]);
    expect(answerConfidences(null)).toEqual([]);
    expect(answerConfidences([{ confidence: 1 }])).toEqual([]);
  });

  it('finds the mean and the busiest bucket', () => {
    expect(mean([])).toBeNull();
    expect(mean([0.5, 1])).toBe(0.75);
    expect(busiestIndex([0, 0])).toBeNull();
    expect(busiestIndex([1, 4, 4, 2])).toBe(1);
  });
});
