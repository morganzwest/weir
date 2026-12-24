import { QUEUE_DEFINITIONS, QUEUE_NAMES } from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import type { EngineDeps } from './types';
import { registerRunWorkers, type WorkerBoss } from './workers';

function fakeBoss() {
  const handlers = new Map<string, (jobs: { id: string; data: unknown }[]) => Promise<void>>();
  const options = new Map<string, unknown>();
  const boss = {
    createQueue: vi.fn(async () => {}),
    work: vi.fn(async (name: string, opts: unknown, handler: never) => {
      handlers.set(name, handler);
      options.set(name, opts);
      return name;
    }),
  };
  return { boss: boss as unknown as WorkerBoss & typeof boss, handlers, options };
}

const deps = (): EngineDeps & { logger: { warn: ReturnType<typeof vi.fn> } } =>
  ({
    clock: { now: () => new Date('2026-12-05T10:00:00Z') },
    random: () => 0.5,
    handlers: {},
    logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  }) as never;

describe('registerRunWorkers', () => {
  it('creates every queue and works the run queues, approval SLAs and wait timeouts with the given concurrency', async () => {
    const { boss, options } = fakeBoss();
    await registerRunWorkers(boss, deps(), { advanceConcurrency: 5 });
    expect(boss.createQueue).toHaveBeenCalledTimes(QUEUE_DEFINITIONS.length);
    expect([...options.keys()]).toEqual([
      QUEUE_NAMES.runStart,
      QUEUE_NAMES.runAdvance,
      QUEUE_NAMES.runTimeout,
      QUEUE_NAMES.approvalSla,
      QUEUE_NAMES.waitTimeout,
    ]);
    expect(options.get(QUEUE_NAMES.runAdvance)).toEqual({
      localConcurrency: 5,
      pollingIntervalSeconds: 1,
      notifyPollingIntervalSeconds: 1,
    });
    expect(options.get(QUEUE_NAMES.runStart)).toEqual({
      localConcurrency: 2,
      pollingIntervalSeconds: 2,
      notifyPollingIntervalSeconds: 2,
    });
  });

  it('polls for delayed jobs often enough that retry backoff and delays keep their time (FR-72)', async () => {
    // NOTIFY only wakes workers for jobs that are ready now; a job sent with startAfter (retry
    // backoff, delay steps, lease and lock re-checks) is found by polling. pg-boss relaxes that
    // poll to 30 s while NOTIFY is active, which would turn a 1 s backoff into up to 30 s.
    const { boss, options } = fakeBoss();
    await registerRunWorkers(boss, deps());
    for (const name of [
      QUEUE_NAMES.runStart,
      QUEUE_NAMES.runAdvance,
      QUEUE_NAMES.runTimeout,
      QUEUE_NAMES.approvalSla,
      QUEUE_NAMES.waitTimeout,
    ]) {
      const opts = options.get(name) as { notifyPollingIntervalSeconds?: number };
      expect(opts.notifyPollingIntervalSeconds).toBeLessThanOrEqual(2);
    }
  });

  it('drops jobs with an invalid payload instead of retrying them', async () => {
    const { boss, handlers } = fakeBoss();
    const d = deps();
    await registerRunWorkers(boss, d);
    await handlers.get(QUEUE_NAMES.runAdvance)?.([{ id: 'job-1', data: { runId: 'nope' } }]);
    expect(d.logger.warn).toHaveBeenCalledWith(
      { queue: QUEUE_NAMES.runAdvance, jobId: 'job-1' },
      'dropped a job with an invalid payload',
    );
    await handlers.get(QUEUE_NAMES.approvalSla)?.([{ id: 'job-2', data: { approvalId: 'nope' } }]);
    expect(d.logger.warn).toHaveBeenCalledWith(
      { queue: QUEUE_NAMES.approvalSla, jobId: 'job-2' },
      'dropped a job with an invalid payload',
    );
    // T4.3: a wait.timeout without its step is dropped too.
    await handlers.get(QUEUE_NAMES.waitTimeout)?.([
      { id: 'job-3', data: { runId: 'run_01jz0000000000000000000000' } },
    ]);
    expect(d.logger.warn).toHaveBeenCalledWith(
      { queue: QUEUE_NAMES.waitTimeout, jobId: 'job-3' },
      'dropped a job with an invalid payload',
    );
  });
});
