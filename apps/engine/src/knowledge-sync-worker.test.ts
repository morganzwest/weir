import { QUEUE_NAMES } from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import { registerKnowledgeSyncWorker } from './knowledge-sync-worker';

const TARGET = {
  orgId: 'org_01h455vb4pex5vsknk084sn02q',
  workspaceId: 'ws_01h455vb4pex5vsknk084sn02q',
  sourceId: 'ks_01h455vb4pex5vsknk084sn02q',
};
const clock = { now: () => new Date('2026-12-08T12:00:00.000Z') };

type Handler = (jobs: { id: string; data: unknown; signal?: AbortSignal }[]) => Promise<void>;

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

describe('knowledge sync workers (D-250)', () => {
  it('schedules the cron every 5 minutes and queues one sync per due source', async () => {
    const boss = fakeBoss();
    await registerKnowledgeSyncWorker(boss as never, {
      clock,
      targets: async () => [TARGET as never],
      sync: vi.fn(),
    });
    expect(boss.schedule).toHaveBeenCalledWith(
      QUEUE_NAMES.knowledgeSync,
      '*/5 * * * *',
      {},
      {
        tz: 'UTC',
      },
    );
    await boss.handlers.get(QUEUE_NAMES.knowledgeSync)?.([{ id: 'j1', data: {} }]);
    expect(boss.send).toHaveBeenCalledWith(QUEUE_NAMES.knowledgeSyncSource, TARGET, {
      singletonKey: TARGET.sourceId,
    });
  });

  it('queues the next page at once while the round goes on, passing the job signal', async () => {
    const boss = fakeBoss();
    const sync = vi.fn().mockResolvedValue({ status: 'more' });
    await registerKnowledgeSyncWorker(boss as never, { clock, sync });
    const signal = new AbortController().signal;
    await boss.handlers.get(QUEUE_NAMES.knowledgeSyncSource)?.([
      { id: 'j1', data: TARGET, signal },
    ]);
    expect(sync).toHaveBeenCalledWith(TARGET, signal);
    expect(boss.send).toHaveBeenCalledWith(QUEUE_NAMES.knowledgeSyncSource, TARGET, {
      singletonKey: TARGET.sourceId,
    });
  });

  it('comes back after Retry-After when Microsoft throttles', async () => {
    const boss = fakeBoss();
    const sync = vi.fn().mockResolvedValue({ status: 'throttled', retryAfterSeconds: 42 });
    await registerKnowledgeSyncWorker(boss as never, { clock, sync });
    await boss.handlers.get(QUEUE_NAMES.knowledgeSyncSource)?.([{ id: 'j1', data: TARGET }]);
    expect(boss.send).toHaveBeenCalledWith(QUEUE_NAMES.knowledgeSyncSource, TARGET, {
      singletonKey: TARGET.sourceId,
      startAfter: 42,
    });
  });

  it('ends the chain when the round finished, failed or was skipped', async () => {
    for (const outcome of [
      { status: 'done', changed: true },
      { status: 'failed', error: 'auth_failed' },
      { status: 'skipped' },
    ]) {
      const boss = fakeBoss();
      const sync = vi.fn().mockResolvedValue(outcome);
      await registerKnowledgeSyncWorker(boss as never, { clock, sync });
      await boss.handlers.get(QUEUE_NAMES.knowledgeSyncSource)?.([{ id: 'j1', data: TARGET }]);
      expect(boss.send).not.toHaveBeenCalled();
    }
  });

  it('lets an unexpected failure reach pg-boss and drops an invalid payload', async () => {
    const boss = fakeBoss();
    const sync = vi.fn().mockRejectedValue(new Error('db down'));
    await registerKnowledgeSyncWorker(boss as never, { clock, sync });
    const handler = boss.handlers.get(QUEUE_NAMES.knowledgeSyncSource);
    await expect(handler?.([{ id: 'j1', data: TARGET }])).rejects.toThrow('db down');
    sync.mockClear();
    await handler?.([{ id: 'j2', data: { sourceId: 'nope' } }]);
    expect(sync).not.toHaveBeenCalled();
    expect(boss.send).not.toHaveBeenCalled();
  });
});
