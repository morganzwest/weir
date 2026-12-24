import { QUEUE_NAMES } from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import { registerAlertsWorker } from './alerts-worker';

const clock = { now: () => new Date('2026-12-08T12:00:00.000Z') };
const JOB = {
  orgId: 'org_01h455vb4pex5vsknk084sn02q',
  workspaceId: 'ws_01h455vb4pex5vsknk084sn02q',
  userId: 'usr_01h455vb4pex5vsknk084sn02q',
  kind: 'approval_needed',
  approvalId: 'apr_01h455vb4pex5vsknk084sn02q',
};

type Handler = (jobs: { id: string; data: unknown }[]) => Promise<void>;

function fakeBoss() {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    work: vi.fn(async (queue: string, _options: unknown, fn: Handler) => {
      handlers.set(queue, fn);
      return 'worker';
    }),
  };
}

function fakeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

describe('alert workers (D-281, D-282)', () => {
  it('sends each email and browser job through the core services', async () => {
    const boss = fakeBoss();
    const email = vi.fn().mockResolvedValue('delivered');
    const push = vi.fn().mockResolvedValue('removed');
    const logger = fakeLogger();
    await registerAlertsWorker(boss as never, { clock, email, push, logger: logger as never });
    await boss.handlers.get(QUEUE_NAMES.notificationEmail)?.([{ id: 'j1', data: JOB }]);
    await boss.handlers.get(QUEUE_NAMES.notificationPush)?.([
      { id: 'j2', data: { ...JOB, subscriptionId: 'psh_01h455vb4pex5vsknk084sn02q' } },
    ]);
    expect(email).toHaveBeenCalledWith(JOB);
    expect(push).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(
      { queue: QUEUE_NAMES.notificationEmail, jobId: 'j1', outcome: 'delivered' },
      'alert email',
    );
  });

  it('lets a retryable failure throw so pg-boss retries it', async () => {
    const boss = fakeBoss();
    const email = vi.fn().mockRejectedValue(new Error('SMTP down'));
    await registerAlertsWorker(boss as never, { clock, email, push: vi.fn() });
    await expect(
      boss.handlers.get(QUEUE_NAMES.notificationEmail)?.([{ id: 'j1', data: JOB }]),
    ).rejects.toThrow('SMTP down');
  });

  it('drops jobs with one warning when SMTP or VAPID keys are not configured', async () => {
    const boss = fakeBoss();
    const logger = fakeLogger();
    await registerAlertsWorker(boss as never, { clock, env: {}, logger: logger as never });
    const jobs = [
      { id: 'j1', data: JOB },
      { id: 'j2', data: JOB },
    ];
    await boss.handlers.get(QUEUE_NAMES.notificationEmail)?.(jobs);
    await boss.handlers.get(QUEUE_NAMES.notificationPush)?.(jobs);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.info).not.toHaveBeenCalled();
  });
});
