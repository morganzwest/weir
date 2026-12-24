import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { breachCount, isPasswordBreached } from './breached-password';

const sha1 = (value: string) => createHash('sha1').update(value).digest('hex').toUpperCase();

function rangeResponse(password: string, count: number): string {
  const suffix = sha1(password).slice(5);
  return [
    '0018A45C4D1DEF81644B54AB7F969B88D65:1',
    `${suffix}:${count}`,
    'FFFFF0000000000000000000000000000AB:0',
  ].join('\r\n');
}

describe('breachCount', () => {
  it('finds the suffix case-insensitively', () => {
    expect(breachCount('ABC:3\nDEF:7', 'def')).toBe(7);
  });

  it('treats padding rows and absent suffixes as not breached', () => {
    expect(breachCount('ABC:0', 'abc')).toBe(0);
    expect(breachCount('ABC:3', 'xyz')).toBe(0);
  });
});

describe('isPasswordBreached (D-04)', () => {
  it('sends only the first five hex characters of the SHA-1 hash', async () => {
    const fetchMock = vi.fn(async () => new Response(rangeResponse('password123456', 42)));
    await expect(isPasswordBreached('password123456', { fetch: fetchMock })).resolves.toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.pwnedpasswords.com/range/${sha1('password123456').slice(0, 5)}`);
    expect(url).not.toContain(sha1('password123456').slice(5));
    expect(new Headers(init.headers).get('Add-Padding')).toBe('true');
  });

  it('accepts a password that is not in the range', async () => {
    const fetchMock = vi.fn(async () => new Response('0018A45C4D1DEF81644B54AB7F969B88D65:1'));
    await expect(isPasswordBreached('a fresh passphrase', { fetch: fetchMock })).resolves.toBe(
      false,
    );
  });

  it('fails open and warns when the service errors', async () => {
    const warn = vi.fn();
    const fetchMock = vi.fn(async () => new Response('busy', { status: 503 }));
    await expect(
      isPasswordBreached('password123456', { fetch: fetchMock, logger: { warn } }),
    ).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith({ status: 503 }, expect.stringContaining('accepted'));
  });

  it('fails open and warns when the network is down', async () => {
    const warn = vi.fn();
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(
      isPasswordBreached('password123456', { fetch: fetchMock, logger: { warn } }),
    ).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith({ reason: 'TypeError' }, expect.any(String));
  });

  it('never calls the service when disabled', async () => {
    const fetchMock = vi.fn();
    await expect(
      isPasswordBreached('password123456', { enabled: false, fetch: fetchMock }),
    ).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
