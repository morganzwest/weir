import { QUEUE_NAMES } from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import { registerScheduleWorker } from './schedule-worker';

type Handler = (jobs: { id: string; data: unknown }[]) => Promise<void>;

function fakeBoss() {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    schedule: vi.fn().mockResolvedValue(undefined),
    work: vi.fn(async (queue: string, _options: unknown, fn: Handler) => {
      handlers.set(queue, fn);
      return 'worker';
    }),
  };
}

const clock = { now: () => new Date('2026-07-01T08:00:00.000Z') };
const fakeLogger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe('schedule.tick worker (SPEC §7.3, ADR 0010)', () => {
  it('schedules the job every minute and runs the due schedules', async () => {
    const boss = fakeBoss();
    const logger = fakeLogger();
    const tick = vi.fn().mockResolvedValue({ published: 2, blocked: 0, failed: 0 });
    await registerScheduleWorker(boss as never, { clock, logger: logger as never, tick });
    expect(boss.schedule).toHaveBeenCalledWith(
      QUEUE_NAMES.scheduleTick,
      '* * * * *',
      {},
      { tz: 'UTC' },
    );
    await boss.handlers.get(QUEUE_NAMES.scheduleTick)?.([{ id: 'j1', data: {} }]);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledTimes(1);
  });

  it('logs nothing for a minute with nothing due, and drops an invalid payload', async () => {
    const boss = fakeBoss();
    const logger = fakeLogger();
    const tick = vi.fn().mockResolvedValue({ published: 0, blocked: 0, failed: 0 });
    await registerScheduleWorker(boss as never, { clock, logger: logger as never, tick });
    const handler = boss.handlers.get(QUEUE_NAMES.scheduleTick);
    await handler?.([
      { id: 'j1', data: null },
      { id: 'j2', data: { flowId: 'x' } },
    ]);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('reports a tick that could not read the schedules', async () => {
    const boss = fakeBoss();
    const logger = fakeLogger();
    const tick = vi.fn().mockRejectedValue(new Error('database down'));
    await registerScheduleWorker(boss as never, { clock, logger: logger as never, tick });
    await expect(
      boss.handlers.get(QUEUE_NAMES.scheduleTick)?.([{ id: 'j1', data: {} }]),
    ).rejects.toThrow('database down');
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
