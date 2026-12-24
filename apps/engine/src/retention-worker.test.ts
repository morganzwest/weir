import { QUEUE_NAMES } from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import { fanOutRetentionSweep, registerRetentionWorker } from './retention-worker';

const clockAt = (iso: string) => ({ now: () => new Date(iso) });
const ws1 = {
  orgId: 'org_01h455vb4pex5vsknk084sn02q',
  workspaceId: 'ws_01h455vb4pex5vsknk084sn02q',
};
const ws2 = {
  orgId: 'org_01h455vb4pex5vsknk084sn02q',
  workspaceId: 'ws_01h455vb4pex5vsknk084sn02r',
};
const swept = (target: typeof ws1) => ({
  ...target,
  skipped: null,
  counts: {},
  entrySeq: null,
});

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

describe('retention workers (T6.3, D-151, D-156)', () => {
  it('schedules the cron at 02:30 UTC and fans out one job per workspace, keyed by workspace', async () => {
    const boss = fakeBoss();
    const sweep = vi.fn();
    await registerRetentionWorker(boss as never, {
      clock: clockAt('2026-12-06T02:30:00.000Z'),
      targets: async () => [ws1, ws2],
      sweep,
    });
    expect(boss.schedule).toHaveBeenCalledWith(
      QUEUE_NAMES.retentionSweep,
      '30 2 * * *',
      {},
      { tz: 'UTC' },
    );
    await boss.handlers.get(QUEUE_NAMES.retentionSweep)?.([{ id: 'j1', data: {} }]);
    expect(sweep).not.toHaveBeenCalled();
    expect(boss.send).toHaveBeenCalledTimes(2);
    expect(boss.send).toHaveBeenCalledWith(QUEUE_NAMES.retentionSweepWorkspace, ws2, {
      singletonKey: ws2.workspaceId,
    });
  });

  it('sweeps one workspace per job at the clock time and fails only that job', async () => {
    const boss = fakeBoss();
    const sweep = vi.fn(async (target: typeof ws1) => {
      if (target.workspaceId === ws2.workspaceId) throw new Error('boom');
      return swept(target);
    });
    await registerRetentionWorker(boss as never, {
      clock: clockAt('2026-12-06T02:30:00.000Z'),
      sweep: sweep as never,
    });
    const handler = boss.handlers.get(QUEUE_NAMES.retentionSweepWorkspace);
    await handler?.([{ id: 'j1', data: ws1 }]);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect((sweep.mock.calls[0] as unknown[])[1]).toEqual(new Date('2026-12-06T02:30:00.000Z'));
    await expect(handler?.([{ id: 'j2', data: ws2 }])).rejects.toThrow('boom');
    // An invalid payload is dropped, not retried.
    await handler?.([{ id: 'j3', data: { workspaceId: 'nope' } }]);
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it('re-indexes subject keys for the workspace of a subject_keys.reindex job', async () => {
    const boss = fakeBoss();
    const reindex = vi.fn().mockResolvedValue({ events: 3, approvals: 1 });
    await registerRetentionWorker(boss as never, {
      clock: clockAt('2026-12-06T02:30:00.000Z'),
      reindex,
    });
    await boss.handlers.get(QUEUE_NAMES.subjectKeysReindex)?.([{ id: 'j1', data: ws1 }]);
    expect(reindex).toHaveBeenCalledWith(ws1);
  });

  it('counts only the workspaces whose job was queued (one queued sweep per workspace)', async () => {
    const boss = fakeBoss();
    boss.send.mockResolvedValueOnce('job').mockResolvedValueOnce(null);
    const sent = await fanOutRetentionSweep(boss as never, {
      clock: clockAt('2026-12-06T02:30:00.000Z'),
      targets: async () => [ws1, ws2],
    });
    expect(sent).toBe(1);
  });
});
