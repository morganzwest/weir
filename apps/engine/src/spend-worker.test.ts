import { QUEUE_NAMES } from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import { registerSpendWorker } from './spend-worker';

const ORG_A = 'org_01h455vb4pex5vsknk084sn02q';
const ORG_B = 'org_01h455vb4pex5vsknk084sn02r';
const clock = { now: () => new Date('2026-12-08T10:05:00.000Z') };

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

describe('spend alert workers (D-284)', () => {
  it('schedules the check every five minutes and fans out one job per organisation', async () => {
    const boss = fakeBoss();
    const check = vi.fn();
    await registerSpendWorker(boss as never, {
      clock,
      targets: async () => [{ orgId: ORG_A }, { orgId: ORG_B }],
      check,
    });
    expect(boss.schedule).toHaveBeenCalledWith(
      QUEUE_NAMES.spendAlertsCheck,
      '*/5 * * * *',
      {},
      { tz: 'UTC' },
    );
    await boss.handlers.get(QUEUE_NAMES.spendAlertsCheck)?.([{ id: 'j1', data: {} }]);
    expect(check).not.toHaveBeenCalled();
    expect(boss.send).toHaveBeenCalledTimes(2);
    expect(boss.send).toHaveBeenCalledWith(
      QUEUE_NAMES.spendAlertsCheckOrg,
      { orgId: ORG_B },
      { singletonKey: ORG_B },
    );
    await boss.handlers.get(QUEUE_NAMES.spendAlertsCheck)?.([{ id: 'j2', data: { x: 1 } }]);
    expect(boss.send).toHaveBeenCalledTimes(2);
  });

  it('checks one organisation per job at the clock time, drops bad payloads and rethrows failures', async () => {
    const boss = fakeBoss();
    const check = vi
      .fn()
      .mockResolvedValueOnce(['spa_01h455vb4pex5vsknk084sn02q'])
      .mockRejectedValueOnce(new Error('db down'));
    await registerSpendWorker(boss as never, { clock, targets: async () => [], check });
    const handler = boss.handlers.get(QUEUE_NAMES.spendAlertsCheckOrg);
    await handler?.([{ id: 'j1', data: { orgId: ORG_A } }]);
    expect(check).toHaveBeenCalledWith(ORG_A, clock.now());
    await handler?.([{ id: 'j2', data: { orgId: 'nope' } }]);
    expect(check).toHaveBeenCalledTimes(1);
    await expect(handler?.([{ id: 'j3', data: { orgId: ORG_B } }])).rejects.toThrow('db down');
  });
});
