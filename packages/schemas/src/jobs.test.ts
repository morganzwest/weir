import { describe, expect, it } from 'vitest';
import {
  QUEUE_DEFINITIONS,
  QUEUE_NAMES,
  runAdvanceJobSchema,
  runStartJobSchema,
  runTimeoutJobSchema,
  SCHEDULE_TICK_CRON,
} from './jobs';

describe('engine queues (SPEC §7.3)', () => {
  it('defines run.start with retry 5 and backoff', () => {
    expect(QUEUE_DEFINITIONS.find((q) => q.name === QUEUE_NAMES.runStart)).toMatchObject({
      retryLimit: 5,
      retryBackoff: true,
    });
  });

  it('defines each queue once, under a pg-boss compatible name', () => {
    const names = QUEUE_DEFINITIONS.map((q) => q.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of Object.values(QUEUE_NAMES)) expect(name).toMatch(/^[\w.\-/]+$/);
  });

  it('defines schedule.tick, whose retry is the next minute (ADR 0010)', () => {
    expect(SCHEDULE_TICK_CRON).toBe('* * * * *');
    expect(QUEUE_DEFINITIONS.find((q) => q.name === QUEUE_NAMES.scheduleTick)).toMatchObject({
      retryLimit: 0,
    });
  });

  it('accepts only a run ID as the run.start payload', () => {
    expect(runStartJobSchema.parse({ runId: 'run_01h455vb4pex5vsknk084sn02q' })).toEqual({
      runId: 'run_01h455vb4pex5vsknk084sn02q',
    });
    expect(runStartJobSchema.safeParse({ runId: 'flw_01h455vb4pex5vsknk084sn02q' }).success).toBe(
      false,
    );
    expect(
      runStartJobSchema.safeParse({ runId: 'run_01h455vb4pex5vsknk084sn02q', extra: 1 }).success,
    ).toBe(false);
  });

  it('keeps one queued run.advance job per run and wakes workers at once (D-104)', () => {
    expect(QUEUE_DEFINITIONS.find((q) => q.name === QUEUE_NAMES.runAdvance)).toMatchObject({
      policy: 'short',
      notify: true,
      retryBackoff: true,
    });
    const advance = QUEUE_DEFINITIONS.find((q) => q.name === QUEUE_NAMES.runAdvance);
    expect(advance?.heartbeatSeconds).toBeGreaterThanOrEqual(10);
    expect(QUEUE_DEFINITIONS.some((q) => q.name === QUEUE_NAMES.runTimeout)).toBe(true);
  });

  it('accepts only a run ID as the run.advance and run.timeout payloads', () => {
    const runId = 'run_01h455vb4pex5vsknk084sn02q';
    expect(runAdvanceJobSchema.parse({ runId })).toEqual({ runId });
    expect(runTimeoutJobSchema.parse({ runId })).toEqual({ runId });
    expect(runAdvanceJobSchema.safeParse({ runId, at: 1 }).success).toBe(false);
  });
});
