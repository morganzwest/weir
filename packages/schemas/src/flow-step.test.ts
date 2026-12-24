import { describe, expect, it } from 'vitest';
import { STEP_STATUSES, stepIdempotencyKey, stepRecordSchema } from './flow-step';

const tid = (prefix: string, n = 0) =>
  `${prefix}_01jf8z3k5m6n7p8q9r0s1t2v${String(n).padStart(2, '0')}`;

const step = {
  id: tid('stp'),
  runId: tid('run'),
  nodeId: 'n4',
  name: 'Apply early check-in policy',
  type: 'agent',
  status: 'completed',
  attempt: 1,
  startedAt: '2026-12-05T10:00:00.000Z',
  endedAt: '2026-12-05T10:00:02.500Z',
  input: { task: 'Decide.' },
  output: { decision: 'approve_free', reason: 'Policy §2.1' },
  error: null,
  memoised: false,
  agent: {
    agentId: tid('ag'),
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    temperature: 0,
    promptHash: 'a'.repeat(64),
    retrievedChunkIds: [tid('chk', 1), tid('chk', 2)],
    tokensIn: 1400,
    tokensOut: 120,
    costMicroPence: 4_800_000,
  },
  logs: [
    { ts: '2026-12-05T10:00:00.000Z', level: 'info', msg: 'Step started' },
    { ts: '2026-12-05T10:00:02.500Z', level: 'info', msg: 'Completed, checkpoint saved' },
  ],
};

describe('stepRecordSchema (SPEC §6.4)', () => {
  it('accepts a completed agent step', () => {
    expect(stepRecordSchema.parse(step)).toEqual(step);
  });

  it('accepts a running step without an agent block', () => {
    const { agent: _agent, ...rest } = step;
    expect(
      stepRecordSchema.safeParse({
        ...rest,
        type: 'record',
        status: 'running',
        endedAt: null,
        output: null,
      }).success,
    ).toBe(true);
  });

  it('has the SPEC statuses', () => {
    expect(STEP_STATUSES).toEqual([
      'running',
      'retrying',
      'waiting',
      'completed',
      'failed',
      'skipped',
    ]);
    for (const status of STEP_STATUSES) {
      expect(stepRecordSchema.safeParse({ ...step, status }).success).toBe(true);
    }
    expect(stepRecordSchema.safeParse({ ...step, status: 'queued' }).success).toBe(false);
  });

  it.each([
    ['attempt 0', { attempt: 0 }],
    ['a run ID with the wrong prefix', { runId: tid('evt') }],
    ['an unknown node type', { type: 'task' }],
    ['a local time', { startedAt: '2026-12-05T10:00:00+01:00' }],
    ['an unknown log level', { logs: [{ ts: step.startedAt, level: 'trace', msg: 'x' }] }],
    ['an unknown property', { extra: true }],
    ['a fractional cost', { agent: { ...step.agent, costMicroPence: 1.5 } }],
    ['a bad prompt hash', { agent: { ...step.agent, promptHash: 'abc' } }],
  ])('refuses %s', (_label, patch) => {
    expect(stepRecordSchema.safeParse({ ...step, ...patch }).success).toBe(false);
  });

  it('builds the side-effect idempotency key (CONVENTIONS §7)', () => {
    expect(stepIdempotencyKey('run_1', 'n4', 2)).toBe('run_1:n4:2');
  });
});
