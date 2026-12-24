import type { TraceNode } from '@weir/core';
import { describe, expect, it } from 'vitest';
import { traceRunIds } from './trace-runs';

const run = (id: string, children: TraceNode[] = []): TraceNode => ({
  kind: 'run',
  id,
  flowId: 'flw_1',
  flowName: 'Flow',
  flowVersion: 1,
  draftRevision: null,
  status: 'running',
  test: false,
  children,
});

const event = (id: string, children: TraceNode[] = []): TraceNode => ({
  kind: 'event',
  id,
  ts: '2026-12-05T10:00:00.000Z',
  name: 'a.b',
  status: 'accepted',
  source: { kind: 'api', label: 'Key' },
  test: false,
  replayOf: null,
  children,
});

describe('traceRunIds', () => {
  it('collects runs at every depth', () => {
    const nodes = [event('e1', [run('r1', [event('e2', [run('r2')])]), run('r3')]), event('e3')];
    expect([...traceRunIds(nodes)].sort()).toEqual(['r1', 'r2', 'r3']);
    expect(traceRunIds([]).size).toBe(0);
  });
});
