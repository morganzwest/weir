import { describe, expect, it } from 'vitest';
import {
  AUTH_LIMITS,
  clientIp,
  createMemoryThrottleStore,
  createThrottle,
  throttleKey,
} from './throttle';

function setup() {
  let now = Date.UTC(2026, 11, 5, 9, 0, 0);
  const store = createMemoryThrottleStore(() => now);
  const throttle = createThrottle(store, 'test-secret');
  return {
    throttle,
    advance: (seconds: number) => {
      now += seconds * 1000;
    },
  };
}

describe('throttleKey', () => {
  it('never contains the subject and ignores case and spacing', () => {
    const key = throttleKey('s', 'signInEmailIp', ['Morgan@NQG.example ', '10.0.0.1']);
    expect(key).toMatch(/^signInEmailIp:[0-9a-f]{64}$/);
    expect(key).not.toContain('morgan');
    expect(key).toBe(throttleKey('s', 'signInEmailIp', ['morgan@nqg.example', '10.0.0.1']));
  });

  it('differs per secret and per limit', () => {
    expect(throttleKey('a', 'signInIp', ['1'])).not.toBe(throttleKey('b', 'signInIp', ['1']));
    expect(throttleKey('a', 'signInIp', ['1']).split(':')[1]).not.toBe(
      throttleKey('a', 'signUpIp', ['1']).split(':')[1],
    );
  });
});

describe('createThrottle (D-04)', () => {
  it('allows five failed sign-ins per email and IP, then limits for 15 minutes', async () => {
    const { throttle, advance } = setup();
    for (let i = 0; i < AUTH_LIMITS.signInEmailIp.max; i++) {
      expect(await throttle.isLimited('signInEmailIp', 'a@x.test', '1.1.1.1')).toBe(false);
      await throttle.hit('signInEmailIp', 'a@x.test', '1.1.1.1');
    }
    expect(await throttle.isLimited('signInEmailIp', 'a@x.test', '1.1.1.1')).toBe(true);
    // Another IP for the same email is a separate counter.
    expect(await throttle.isLimited('signInEmailIp', 'a@x.test', '2.2.2.2')).toBe(false);
    advance(15 * 60 - 1);
    expect(await throttle.isLimited('signInEmailIp', 'a@x.test', '1.1.1.1')).toBe(true);
    advance(1);
    expect(await throttle.isLimited('signInEmailIp', 'a@x.test', '1.1.1.1')).toBe(false);
  });

  it('reports when a hit goes over the limit', async () => {
    const { throttle } = setup();
    const results: boolean[] = [];
    for (let i = 0; i < 6; i++) results.push(await throttle.hit('verificationEmail', 'a@x.test'));
    expect(results).toEqual([false, false, false, false, false, true]);
  });

  it('gives back one attempt on release, never below zero and never into a new window', async () => {
    const { throttle, advance } = setup();
    for (let i = 0; i < 6; i++) await throttle.hit('signInEmailIp', 'a@x.test', '1.1.1.1');
    await throttle.release('signInEmailIp', 'a@x.test', '1.1.1.1');
    expect(await throttle.isLimited('signInEmailIp', 'a@x.test', '1.1.1.1')).toBe(true);
    await throttle.release('signInEmailIp', 'a@x.test', '1.1.1.1');
    expect(await throttle.isLimited('signInEmailIp', 'a@x.test', '1.1.1.1')).toBe(false);
    for (let i = 0; i < 10; i++) await throttle.release('signInIp', '1.1.1.1');
    expect(await throttle.hit('signInIp', '1.1.1.1')).toBe(false);
    advance(15 * 60);
    await throttle.release('signInEmailIp', 'a@x.test', '1.1.1.1');
    expect(await throttle.isLimited('signInEmailIp', 'a@x.test', '1.1.1.1')).toBe(false);
  });

  it('clears a counter on reset', async () => {
    const { throttle } = setup();
    for (let i = 0; i < 5; i++) await throttle.hit('signInEmailIp', 'a@x.test', '1.1.1.1');
    await throttle.reset('signInEmailIp', 'a@x.test', '1.1.1.1');
    expect(await throttle.isLimited('signInEmailIp', 'a@x.test', '1.1.1.1')).toBe(false);
  });
});

describe('clientIp', () => {
  it('takes the hop our proxy appended, not what the client claimed', () => {
    expect(clientIp(new Headers({ 'x-forwarded-for': '6.6.6.6, 203.0.113.9' }))).toBe(
      '203.0.113.9',
    );
  });

  it('falls back to X-Real-IP and then unknown', () => {
    expect(clientIp(new Headers({ 'x-real-ip': '198.51.100.2' }))).toBe('198.51.100.2');
    expect(clientIp(new Headers())).toBe('unknown');
    expect(clientIp(undefined)).toBe('unknown');
  });
});
