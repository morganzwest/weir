import { describe, expect, it } from 'vitest';
import {
  WAIT_COPY,
  WAIT_KEY_MAX,
  waitDataPath,
  waitingForEventSchema,
  waitKeyFor,
  waitKeyOf,
  waitStepOutput,
} from './wait';

const event = (data: unknown, correlationId = 'cor_01jz0000000000000000000000') => ({
  correlationId,
  data,
});

describe('waitDataPath', () => {
  it('reads the segments under data', () => {
    expect(waitDataPath('data.workOrderId')).toEqual(['workOrderId']);
    expect(waitDataPath('data.items[0]["first name"]')).toEqual(['items', 0, 'first name']);
  });

  it('is null for correlationId and anything that is not a data path', () => {
    expect(waitDataPath('correlationId')).toBeNull();
    expect(waitDataPath('data')).toBeNull();
    expect(waitDataPath('event.data.x')).toBeNull();
    expect(waitDataPath('data.')).toBeNull();
  });
});

describe('waitKeyOf', () => {
  it('keys text, finite numbers and booleans by their JSON text', () => {
    expect(waitKeyOf('WO-5012')).toBe('"WO-5012"');
    expect(waitKeyOf(42)).toBe('42');
    expect(waitKeyOf(1.0)).toBe('1');
    expect(waitKeyOf(true)).toBe('true');
  });

  it('keeps text and the number apart', () => {
    expect(waitKeyOf('42')).not.toBe(waitKeyOf(42));
  });

  it('matches nothing for null, objects, arrays, non-finite numbers and long values', () => {
    for (const value of [null, undefined, {}, [], [1], Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(waitKeyOf(value)).toBeNull();
    }
    expect(waitKeyOf('x'.repeat(WAIT_KEY_MAX))).toBeNull();
    expect(waitKeyOf('x'.repeat(WAIT_KEY_MAX - 2))).not.toBeNull();
  });
});

describe('waitKeyFor', () => {
  it('uses the correlation ID for correlationId', () => {
    expect(waitKeyFor('correlationId', event({}, 'cor_x'))).toBe('cor_x');
  });

  it('reads the data path', () => {
    expect(waitKeyFor('data.workOrderId', event({ workOrderId: 'WO-1' }))).toBe('"WO-1"');
    expect(waitKeyFor('data.a.b', event({ a: { b: 7 } }))).toBe('7');
  });

  it('is null when the path is missing or not a scalar', () => {
    expect(waitKeyFor('data.workOrderId', event({}))).toBeNull();
    expect(waitKeyFor('data.a', event({ a: { b: 1 } }))).toBeNull();
    expect(waitKeyFor('data.a', event(null))).toBeNull();
    expect(waitKeyFor('nonsense', event({ nonsense: 1 }))).toBeNull();
  });
});

describe('waitingForEventSchema', () => {
  const ok = {
    kind: 'wait',
    nodeId: 'n5',
    stepId: 'stp_01jz0000000000000000000000',
    since: '2026-12-05T10:00:00.000Z',
    event: 'maintenance.dispatch.confirmed',
    match: 'correlationId',
    key: 'cor_x',
    until: '2026-12-05T10:30:00.000Z',
  };

  it('accepts a wait and keeps an attached resolution', () => {
    const parsed = waitingForEventSchema.safeParse({ ...ok, resolution: { port: 'out' } });
    expect(parsed.success).toBe(true);
  });

  it('refuses approvals and incomplete waits', () => {
    expect(waitingForEventSchema.safeParse({ ...ok, kind: 'approval' }).success).toBe(false);
    expect(waitingForEventSchema.safeParse({ ...ok, key: '' }).success).toBe(false);
  });
});

describe('waitStepOutput and copy', () => {
  it('carries the received event with its data', () => {
    expect(
      waitStepOutput({
        id: 'evt_1',
        name: 'x.y',
        correlationId: 'cor_1',
        ts: '2026-12-05T10:00:00.000Z',
        data: { a: 1 },
      }),
    ).toEqual({
      eventId: 'evt_1',
      event: 'x.y',
      correlationId: 'cor_1',
      receivedAt: '2026-12-05T10:00:00.000Z',
      data: { a: 1 },
    });
  });

  it('never quotes a data value in the copy', () => {
    expect(WAIT_COPY.log.waiting('x.y', 'data.email')).toBe(
      'Waiting for x.y with the same data.email',
    );
    expect(WAIT_COPY.timedOut('x.y')).toBe('Timed out waiting for x.y');
    expect(WAIT_COPY.noKey('data.a')).not.toMatch(/—/);
  });
});
