import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { unsignCookieValue } from './signed-cookie';

const SECRET = 'test-secret-with-enough-length-0123456789';
const sign = (value: string, secret = SECRET) =>
  `${value}.${createHmac('sha256', secret).update(value).digest('base64')}`;

describe('unsignCookieValue', () => {
  it('returns the value of a cookie signed with the secret', () => {
    expect(unsignCookieValue(sign('2fa-abc.def'), SECRET)).toBe('2fa-abc.def');
  });

  it('rejects other secrets, tampering and malformed values', () => {
    expect(unsignCookieValue(sign('2fa-abc', 'another-secret'), SECRET)).toBeNull();
    expect(unsignCookieValue(sign('2fa-abc').replace('2fa-abc', '2fa-abd'), SECRET)).toBeNull();
    expect(unsignCookieValue('2fa-abc', SECRET)).toBeNull();
    expect(unsignCookieValue('.abc', SECRET)).toBeNull();
    expect(unsignCookieValue(undefined, SECRET)).toBeNull();
  });
});
