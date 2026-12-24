import { describe, expect, it } from 'vitest';
import { hotEdgeIds, trafficBadge, trafficTitle } from './traffic';

describe('live traffic overlay (build-pages §3.4)', () => {
  it('hides the badge at zero', () => {
    expect(trafficBadge(undefined)).toBeNull();
    expect(trafficBadge({ executions: 0, failed: 0, here: 0 })).toBeNull();
  });

  it('shows runs here now first, then failures, then the count', () => {
    expect(trafficBadge({ executions: 12, failed: 1, here: 2 })).toEqual({
      label: '2 live',
      tone: 'info',
      title: '12 executions in the last hour, 1 failed, 2 here now',
    });
    expect(trafficBadge({ executions: 5, failed: 2, here: 0 })).toMatchObject({
      label: '5',
      tone: 'danger',
    });
    expect(trafficBadge({ executions: 1, failed: 0, here: 0 })).toEqual({
      label: '1',
      tone: 'secondary',
      title: '1 execution in the last hour',
    });
    expect(trafficTitle({ executions: 0, failed: 0, here: 1 })).toBe(
      '0 executions in the last hour, 1 here now',
    );
  });

  it('marks the connections running runs are crossing, from the trigger when none finished', () => {
    const draft = {
      nodes: [
        { id: 'n1', type: 'trigger' },
        { id: 'n2', type: 'code' },
        { id: 'n3', type: 'emit' },
      ],
      edges: [
        { id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' },
        { id: 'n2-n3-out', from: 'n2', to: 'n3', port: 'out' },
      ],
    } as never;
    expect([...hotEdgeIds(draft, [{ from: null, to: 'n2' }])]).toEqual(['n1-n2-out']);
    expect([...hotEdgeIds(draft, [{ from: 'n2', to: 'n3' }])]).toEqual(['n2-n3-out']);
    expect(hotEdgeIds(draft, [{ from: 'n3', to: 'n1' }]).size).toBe(0);
  });
});
