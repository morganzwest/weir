import { describe, expect, it } from 'vitest';
import {
  createRedactor,
  DEFAULT_REDACT_KEYS,
  defaultRedactor,
  normaliseKey,
  REDACTED,
} from './redact';

const { redact, isRedactedKey } = defaultRedactor;

describe('redact', () => {
  it('redacts the known personal data and secret keys from the task list', () => {
    const input = {
      email: 'a@b.com',
      phone: '+44 7700 900000',
      name: 'Ada Lovelace',
      guestName: 'Ada Lovelace',
      password: 'hunter2',
      token: 't',
      apiKey: 'k',
      secret: 's',
      authorization: 'Bearer x',
    };
    const out = redact(input);
    for (const key of Object.keys(input)) expect(out[key as keyof typeof input]).toBe(REDACTED);
  });

  it('redacts at any depth, including inside arrays', () => {
    const out = redact({
      event: { payload: { guest: { email: 'a@b.com', room: '12' } } },
      guests: [{ phone: '1' }, { phone: '2', nights: 3 }],
      headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
    });
    expect(out).toEqual({
      event: { payload: { guest: { email: REDACTED, room: '12' } } },
      guests: [{ phone: REDACTED }, { phone: REDACTED, nights: 3 }],
      headers: { authorization: REDACTED, 'content-type': 'application/json' },
    });
  });

  it('matches keys regardless of case and separators', () => {
    for (const key of [
      'guest_name',
      'Guest-Name',
      'GUESTNAME',
      'email_address',
      'API_KEY',
      'x-api-key',
    ]) {
      expect(isRedactedKey(key)).toBe(true);
    }
  });

  it('redacts any key ending in a secret suffix', () => {
    for (const key of [
      'accessToken',
      'refresh_token',
      'webhookSecret',
      'clientSecret',
      'stripeApiKey',
      'newPassword',
    ]) {
      expect(isRedactedKey(key)).toBe(true);
    }
  });

  it('keeps operational keys that only resemble sensitive ones', () => {
    for (const key of [
      'inputTokens',
      'tokenCount',
      'flowName',
      'nameHash',
      'weir.run_id',
      'status',
      'phoneVerified',
    ]) {
      expect(isRedactedKey(key)).toBe(false);
    }
  });

  it('redacts the whole value of a sensitive key, even when it is an object', () => {
    expect(redact({ address: { line1: '1 High St', city: 'Leeds' } })).toEqual({
      address: REDACTED,
    });
  });

  it('does not mutate the input', () => {
    const input = { user: { email: 'a@b.com' } };
    const out = redact(input);
    expect(input.user.email).toBe('a@b.com');
    expect(out).not.toBe(input);
  });

  it('serialises errors with their own fields redacted and their cause walked', () => {
    const cause = Object.assign(new Error('upstream failed'), { apiKey: 'sk-1' });
    const error = Object.assign(new TypeError('bad input', { cause }), {
      email: 'a@b.com',
      code: 'E1',
    });
    const out = redact({ err: error }) as unknown as { err: Record<string, unknown> };
    expect(out.err).toMatchObject({
      type: 'TypeError',
      message: 'bad input',
      email: REDACTED,
      code: 'E1',
      cause: { type: 'Error', message: 'upstream failed', apiKey: REDACTED },
    });
    expect(out.err.stack).toEqual(expect.stringContaining('bad input'));
  });

  it('replaces circular references instead of recursing forever', () => {
    const node: Record<string, unknown> = { id: 'n1', email: 'a@b.com' };
    node.self = node;
    expect(redact(node)).toEqual({ id: 'n1', email: REDACTED, self: '[circular]' });
  });

  it('keeps repeated (non-circular) references', () => {
    const shared = { id: 's' };
    expect(redact({ a: shared, b: shared })).toEqual({ a: { id: 's' }, b: { id: 's' } });
  });

  it('truncates objects nested deeper than maxDepth', () => {
    const { redact: shallow } = createRedactor({ maxDepth: 1 });
    expect(shallow({ a: { b: { c: 1 } } })).toEqual({ a: { b: '[truncated]' } });
  });

  it('honours toJSON and leaves primitives and dates untouched', () => {
    const date = new Date('2026-01-01T00:00:00Z');
    const custom = { toJSON: () => ({ email: 'a@b.com', id: 'x' }) };
    expect(redact({ at: date, custom, n: 1, s: 'x', b: true, nil: null })).toEqual({
      at: date,
      custom: { email: REDACTED, id: 'x' },
      n: 1,
      s: 'x',
      b: true,
      nil: null,
    });
    expect(redact('plain')).toBe('plain');
  });

  it('accepts a configurable key list, suffix list and censor', () => {
    const custom = createRedactor({
      keys: [...DEFAULT_REDACT_KEYS, 'roomNumber'],
      suffixes: [],
      censor: '***',
    });
    expect(custom.redact({ room_number: '12', email: 'a@b.com', accessToken: 't' })).toEqual({
      room_number: '***',
      email: '***',
      accessToken: 't',
    });
  });

  it('can replace the default list entirely', () => {
    const only = createRedactor({ keys: ['reservationRef'], suffixes: [] });
    expect(only.redact({ reservationRef: 'R1', email: 'a@b.com' })).toEqual({
      reservationRef: REDACTED,
      email: 'a@b.com',
    });
  });

  it('normalises keys by lower-casing and removing separators', () => {
    expect(normaliseKey('Guest_Name-x.y z')).toBe('guestnamexyz');
  });
});
