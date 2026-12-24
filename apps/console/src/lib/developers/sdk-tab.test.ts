import { describe, expect, it } from 'vitest';
import { pickSdkSampleFlow } from './sdk-tab';

const flow = (id: string, status: string, trigger: string, updatedAt: string) => ({
  id,
  status,
  trigger: { name: trigger },
  updatedAt,
});

describe('pickSdkSampleFlow (D-202)', () => {
  it('prefers the active maintenance flow, as in the prototype', () => {
    const flows = [
      flow('a', 'active', 'guest.checkin.early_request', '2026-12-06T10:00:00Z'),
      flow('b', 'active', 'guest.issue.report', '2026-12-01T10:00:00Z'),
    ];
    expect(pickSdkSampleFlow(flows)?.id).toBe('b');
  });

  it('falls back to the newest active flow, then the newest flow, then none', () => {
    expect(
      pickSdkSampleFlow([
        flow('old', 'active', 'x', '2026-12-01T10:00:00Z'),
        flow('new', 'active', 'y', '2026-12-05T10:00:00Z'),
        flow('draft', 'draft', 'z', '2026-12-06T10:00:00Z'),
      ])?.id,
    ).toBe('new');
    expect(pickSdkSampleFlow([flow('draft', 'draft', 'z', '2026-12-06T10:00:00Z')])?.id).toBe(
      'draft',
    );
    expect(pickSdkSampleFlow([])).toBeNull();
  });
});
