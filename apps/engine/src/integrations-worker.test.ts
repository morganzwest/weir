import { QUEUE_NAMES } from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import { registerIntegrationsWorker } from './integrations-worker';

const TARGET = {
  orgId: 'org_01h455vb4pex5vsknk084sn02q',
  workspaceId: 'ws_01h455vb4pex5vsknk084sn02q',
  connectionId: 'hsc_01h455vb4pex5vsknk084sn02q',
};
const clock = { now: () => new Date('2026-12-08T12:00:00.000Z') };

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

const idle = { status: 'active', messages: 0, tickets: 0 } as const;

describe('integration workers (D-218, D-219)', () => {
  it('schedules the HubSpot cron every minute and queues one poll per active connection', async () => {
    const boss = fakeBoss();
    await registerIntegrationsWorker(boss as never, {
      clock,
      targets: async () => [TARGET],
      poll: vi.fn(),
      deliver: vi.fn(),
    });
    expect(boss.schedule).toHaveBeenCalledWith(
      QUEUE_NAMES.hubspotPoll,
      '* * * * *',
      {},
      {
        tz: 'UTC',
      },
    );
    await boss.handlers.get(QUEUE_NAMES.hubspotPoll)?.([{ id: 'j1', data: {} }]);
    expect(boss.send).toHaveBeenCalledWith(QUEUE_NAMES.hubspotPollConnection, TARGET, {
      singletonKey: TARGET.connectionId,
    });
  });

  it('polls a connection and queues the next poll 20 s later while it stays active', async () => {
    const boss = fakeBoss();
    const poll = vi.fn().mockResolvedValue(idle);
    await registerIntegrationsWorker(boss as never, { clock, poll, deliver: vi.fn() });
    await boss.handlers.get(QUEUE_NAMES.hubspotPollConnection)?.([{ id: 'j1', data: TARGET }]);
    expect(poll).toHaveBeenCalledWith(TARGET);
    expect(boss.send).toHaveBeenCalledWith(QUEUE_NAMES.hubspotPollConnection, TARGET, {
      singletonKey: TARGET.connectionId,
      startAfter: 20,
    });
  });

  it('polls every 5 minutes while the connection has webhooks on (D-238)', async () => {
    const boss = fakeBoss();
    const poll = vi.fn().mockResolvedValue({ ...idle, webhooks: true });
    await registerIntegrationsWorker(boss as never, { clock, poll, deliver: vi.fn() });
    await boss.handlers.get(QUEUE_NAMES.hubspotPollConnection)?.([{ id: 'j1', data: TARGET }]);
    expect(boss.send).toHaveBeenCalledWith(QUEUE_NAMES.hubspotPollConnection, TARGET, {
      singletonKey: TARGET.connectionId,
      startAfter: 300,
    });
  });

  it('polls again as soon as the gateway has room when its rate limit stopped a poll', async () => {
    const boss = fakeBoss();
    const poll = vi
      .fn()
      .mockResolvedValueOnce({ ...idle, webhooks: true, retryAfterSeconds: 45 })
      .mockResolvedValueOnce({ ...idle, retryAfterSeconds: 1 });
    await registerIntegrationsWorker(boss as never, { clock, poll, deliver: vi.fn() });
    const handler = boss.handlers.get(QUEUE_NAMES.hubspotPollConnection);
    await handler?.([{ id: 'j1', data: TARGET }]);
    await handler?.([{ id: 'j2', data: TARGET }]);
    expect(boss.send.mock.calls.map(([, , options]) => options.startAfter)).toEqual([45, 20]);
  });

  it('queues a rate-limited sync again after the wait the gateway gave', async () => {
    const boss = fakeBoss();
    const limited = { status: 'rate_limited', messages: 0, tickets: 0 } as const;
    const sync = vi
      .fn()
      .mockResolvedValueOnce({ ...limited, retryAfterSeconds: 60 })
      .mockResolvedValueOnce({ ...limited, retryAfterSeconds: 1 });
    await registerIntegrationsWorker(boss as never, {
      clock,
      poll: vi.fn(),
      sync,
      deliver: vi.fn(),
    });
    const handler = boss.handlers.get(QUEUE_NAMES.hubspotSync);
    await handler?.([{ id: 'j1', data: { ...TARGET, threadId: '77' } }]);
    await handler?.([{ id: 'j2', data: { ...TARGET, ticketId: '601' } }]);
    expect(boss.send.mock.calls).toEqual([
      [
        QUEUE_NAMES.hubspotSync,
        { ...TARGET, threadId: '77' },
        { singletonKey: `${TARGET.connectionId}:thread:77`, startAfter: 60 },
      ],
      [
        QUEUE_NAMES.hubspotSync,
        { ...TARGET, ticketId: '601' },
        { singletonKey: `${TARGET.connectionId}:ticket:601`, startAfter: 10 },
      ],
    ]);
  });

  it('syncs a webhook item and lets a retryable failure reach pg-boss (D-238)', async () => {
    const boss = fakeBoss();
    const sync = vi
      .fn()
      .mockResolvedValueOnce({ status: 'done', messages: 1, tickets: 0 })
      .mockRejectedValueOnce(new Error('HubSpot answered HTTP 429.'));
    await registerIntegrationsWorker(boss as never, {
      clock,
      poll: vi.fn(),
      sync,
      deliver: vi.fn(),
    });
    const handler = boss.handlers.get(QUEUE_NAMES.hubspotSync);
    const data = { ...TARGET, threadId: '77' };
    await handler?.([{ id: 'j1', data }]);
    expect(sync).toHaveBeenCalledWith(data);
    await expect(handler?.([{ id: 'j2', data }])).rejects.toThrow('429');
  });

  it('stops the chain for paused, failed and removed connections and survives errors', async () => {
    for (const status of ['paused', 'failed', 'gone'] as const) {
      const boss = fakeBoss();
      const poll = vi.fn().mockResolvedValue({ ...idle, status });
      await registerIntegrationsWorker(boss as never, { clock, poll, deliver: vi.fn() });
      await boss.handlers.get(QUEUE_NAMES.hubspotPollConnection)?.([{ id: 'j1', data: TARGET }]);
      expect(boss.send).not.toHaveBeenCalled();
    }
    const boss = fakeBoss();
    const poll = vi.fn().mockRejectedValue(new Error('db down'));
    await registerIntegrationsWorker(boss as never, { clock, poll, deliver: vi.fn() });
    await boss.handlers.get(QUEUE_NAMES.hubspotPollConnection)?.([{ id: 'j1', data: TARGET }]);
    expect(boss.send).toHaveBeenCalledTimes(1);
  });

  it('drops a poll job with an invalid payload', async () => {
    const boss = fakeBoss();
    const poll = vi.fn();
    await registerIntegrationsWorker(boss as never, { clock, poll, deliver: vi.fn() });
    await boss.handlers.get(QUEUE_NAMES.hubspotPollConnection)?.([
      { id: 'j1', data: { connectionId: 'nope' } },
    ]);
    expect(poll).not.toHaveBeenCalled();
  });

  it('delivers Teams cards and lets a retryable failure reach pg-boss', async () => {
    const boss = fakeBoss();
    const deliver = vi
      .fn()
      .mockResolvedValueOnce('delivered')
      .mockRejectedValueOnce(new Error('Teams answered HTTP 503.'));
    await registerIntegrationsWorker(boss as never, { clock, poll: vi.fn(), deliver });
    const handler = boss.handlers.get(QUEUE_NAMES.notificationTeams);
    await handler?.([{ id: 'j1', data: { any: 1 } }]);
    expect(deliver).toHaveBeenCalledWith({ any: 1 });
    await expect(handler?.([{ id: 'j2', data: {} }])).rejects.toThrow('503');
  });
});
