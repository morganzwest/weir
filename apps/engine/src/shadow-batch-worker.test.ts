import { describe, expect, it, vi } from 'vitest';
import { shadowBatchHandler } from './shadow-batch-worker';

describe('shadowBatchHandler (D-323)', () => {
  it('runs each job, telling the service when it is the last attempt', async () => {
    const process = vi.fn(async () => ({
      kind: 'done' as const,
      queued: 1,
      skipped: 0,
      waiting: 0,
    }));
    await shadowBatchHandler({ process })([
      { id: 'j1', data: { batchId: 'a' } },
      { id: 'j2', data: { batchId: 'b' }, retryCount: 3 },
    ]);
    expect(process.mock.calls).toEqual([
      [{ batchId: 'a' }, false],
      [{ batchId: 'b' }, true],
    ]);
  });

  it('logs and drops an invalid payload', async () => {
    const warn = vi.fn();
    const logger = { warn } as unknown as NonNullable<
      Parameters<typeof shadowBatchHandler>[0]['logger']
    >;
    await shadowBatchHandler({ logger, process: async () => ({ kind: 'invalid' }) })([
      { id: 'j1', data: {} },
    ]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('lets a failure through so pg-boss retries', async () => {
    const handler = shadowBatchHandler({
      process: async () => {
        throw new Error('HubSpot down');
      },
    });
    await expect(handler([{ id: 'j1', data: {} }])).rejects.toThrow('HubSpot down');
  });
});
