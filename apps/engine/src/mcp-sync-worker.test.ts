import { QUEUE_NAMES } from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import { registerMcpSyncWorker } from './mcp-sync-worker';

const TARGET = {
  orgId: 'org_01h455vb4pex5vsknk084sn02q',
  workspaceId: 'ws_01h455vb4pex5vsknk084sn02q',
  connectionId: 'mcp_01h455vb4pex5vsknk084sn02q',
};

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

describe('MCP re-sync workers (D-302)', () => {
  it('schedules the cron every 30 minutes and queues one re-sync per connected connection', async () => {
    const boss = fakeBoss();
    await registerMcpSyncWorker(boss as never, {
      targets: async () => [TARGET],
      sync: vi.fn(),
    });
    expect(boss.schedule).toHaveBeenCalledWith(
      QUEUE_NAMES.mcpSync,
      '*/30 * * * *',
      {},
      { tz: 'UTC' },
    );
    await boss.handlers.get(QUEUE_NAMES.mcpSync)?.([{ id: 'j1', data: {} }]);
    expect(boss.send).toHaveBeenCalledWith(
      QUEUE_NAMES.mcpSyncConnection,
      { ...TARGET, trigger: 'schedule' },
      { singletonKey: TARGET.connectionId },
    );
  });

  it('re-syncs one connection, and drops a payload that is not a target', async () => {
    const boss = fakeBoss();
    const sync = vi.fn().mockResolvedValue({ status: 'connected', changed: true });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    await registerMcpSyncWorker(boss as never, { sync, logger: logger as never });
    const handler = boss.handlers.get(QUEUE_NAMES.mcpSyncConnection);
    await handler?.([
      { id: 'j1', data: { ...TARGET, trigger: 'tools_changed' } },
      {
        id: 'j2',
        data: { ...TARGET, connectionId: 'hsc_01h455vb4pex5vsknk084sn02q', trigger: 'schedule' },
      },
    ]);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledWith({ ...TARGET, trigger: 'tools_changed' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('logs a failed re-sync and carries on with the next job', async () => {
    const boss = fakeBoss();
    const sync = vi
      .fn()
      .mockRejectedValueOnce(new Error('database down'))
      .mockResolvedValue({ status: 'connected', changed: false });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    await registerMcpSyncWorker(boss as never, { sync, logger: logger as never });
    await boss.handlers.get(QUEUE_NAMES.mcpSyncConnection)?.([
      { id: 'j1', data: { ...TARGET, trigger: 'schedule' } },
      { id: 'j2', data: { ...TARGET, trigger: 'schedule' } },
    ]);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.info).not.toHaveBeenCalled();
  });
});
