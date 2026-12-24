import { QUEUE_NAMES } from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import { registerUsageWorker } from './usage-worker';

const ORG_A = 'org_01h455vb4pex5vsknk084sn02q';
const ORG_B = 'org_01h455vb4pex5vsknk084sn02r';
const clock = { now: () => new Date('2026-12-06T03:15:00.000Z') };

type Handler = (jobs: { id: string; data: unknown }[]) => Promise<void>;

function fakeBoss() {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    schedule: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue('job'),
    work: vi.fn(async (queue: string, _options: unknown, fn: Handler) => {
      handlers.set(queue, fn);
      return 'worker';
    }),
  };
}

describe('usage workers (T7.9, D-159)', () => {
  it('schedules the cron at 03:15 UTC and fans out one job per organisation', async () => {
    const boss = fakeBoss();
    const rollup = vi.fn();
    await registerUsageWorker(boss as never, {
      clock,
      targets: async () => [{ orgId: ORG_A }, { orgId: ORG_B }],
      rollup,
      spendRollup: vi.fn(),
    });
    expect(boss.schedule).toHaveBeenCalledWith(
      QUEUE_NAMES.usageRollup,
      '15 3 * * *',
      {},
      {
        tz: 'UTC',
      },
    );
    await boss.handlers.get(QUEUE_NAMES.usageRollup)?.([{ id: 'j1', data: {} }]);
    expect(rollup).not.toHaveBeenCalled();
    expect(boss.send).toHaveBeenCalledTimes(2);
    expect(boss.send).toHaveBeenCalledWith(
      QUEUE_NAMES.usageRollupOrg,
      { orgId: ORG_B },
      { singletonKey: ORG_B },
    );
  });

  it('counts one organisation per job at the clock time, drops bad payloads and rethrows failures', async () => {
    const boss = fakeBoss();
    const rollup = vi
      .fn()
      .mockResolvedValueOnce([{ period: '2026-12' }])
      .mockRejectedValueOnce(new Error('db down'));
    const spendRollup = vi
      .fn()
      .mockResolvedValue({ from: '2026-11-30', to: '2026-12-06', rows: 4 });
    await registerUsageWorker(boss as never, {
      clock,
      targets: async () => [],
      rollup,
      spendRollup,
    });
    const handler = boss.handlers.get(QUEUE_NAMES.usageRollupOrg);
    await handler?.([{ id: 'j1', data: { orgId: ORG_A } }]);
    expect(rollup).toHaveBeenCalledWith(ORG_A, clock.now());
    // Then the organisation's recent daily spend (D-283).
    expect(spendRollup).toHaveBeenCalledWith(ORG_A, clock.now());
    await handler?.([{ id: 'j2', data: { orgId: 'nope' } }]);
    expect(rollup).toHaveBeenCalledTimes(1);
    await expect(handler?.([{ id: 'j3', data: { orgId: ORG_B } }])).rejects.toThrow('db down');
    expect(spendRollup).toHaveBeenCalledTimes(1);
  });
});
