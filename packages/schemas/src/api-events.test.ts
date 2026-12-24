import { describe, expect, it } from 'vitest';
import { publishEventBodySchema, publishEventHeadersSchema } from './api-events';

describe('POST /v1/events body (D-87)', () => {
  it('defaults data to an empty object', () => {
    expect(publishEventBodySchema.parse({ name: 'guest.checkin.requested' })).toEqual({
      name: 'guest.checkin.requested',
      data: {},
    });
  });

  it('accepts correlation and causation IDs', () => {
    const body = {
      name: 'guest.checkin.requested',
      data: { reservationId: 'AA-1' },
      correlationId: 'cor_01kbqz3t5ee8j9w0r5w1y2z3a4',
      causationId: 'evt_01kbqz3t5ee8j9w0r5w1y2z3a4',
    };
    expect(publishEventBodySchema.parse(body)).toEqual(body);
  });

  it('refuses unknown fields, bad names, non-object data and foreign IDs', () => {
    for (const body of [
      { name: 'guest.checkin.requested', payload: {} },
      { name: 'Guest.Checkin' },
      { name: 'single' },
      { name: 'a.b', data: [] },
      { name: 'a.b', data: 'x' },
      { name: 'a.b', correlationId: 'evt_01kbqz3t5ee8j9w0r5w1y2z3a4' },
      { name: 'a.b', test: true },
    ]) {
      expect(publishEventBodySchema.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });
});

describe('POST /v1/events headers', () => {
  it('keeps other headers and validates the idempotency key', () => {
    expect(
      publishEventHeadersSchema.parse({ authorization: 'Bearer x', 'idempotency-key': 'AA-1' }),
    ).toEqual({ authorization: 'Bearer x', 'idempotency-key': 'AA-1' });
    expect(publishEventHeadersSchema.parse({})).toEqual({});
    for (const key of ['', 'drv:x', 'café', 'x'.repeat(256)]) {
      expect(publishEventHeadersSchema.safeParse({ 'idempotency-key': key }).success, key).toBe(
        false,
      );
    }
  });
});
