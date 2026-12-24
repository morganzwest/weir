import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { newWebhookSecret, signWebhookBody, verifyWebhookSignature } from './signature';

// FR-113, SEC-08, D-124: signature, tolerance and replay window.

const SECRET = 'whsec_test-secret';
const BODY = '{"messageId":"m1","conversationId":"conv-12345","message":"Hi"}';
const NOW = new Date('2026-12-05T10:00:00.000Z');
const T = Math.floor(NOW.getTime() / 1000);

const verify = (header: string | undefined, body: string = BODY, now = NOW) =>
  verifyWebhookSignature({ secret: SECRET, header, body, now });

describe('webhook signatures', () => {
  it('signs {t}.{body} with HMAC-SHA256 as t=<unix>,v1=<hex>', () => {
    const expected = createHmac('sha256', SECRET).update(`${T}.${BODY}`).digest('hex');
    expect(signWebhookBody(SECRET, BODY, T)).toBe(`t=${T},v1=${expected}`);
  });

  it('accepts a fresh signature over the exact body, from bytes or text', () => {
    expect(verify(signWebhookBody(SECRET, BODY, T))).toEqual({ ok: true, timestamp: T });
    expect(
      verifyWebhookSignature({
        secret: SECRET,
        header: signWebhookBody(SECRET, BODY, T),
        body: new TextEncoder().encode(BODY),
        now: NOW,
      }),
    ).toEqual({ ok: true, timestamp: T });
  });

  it('refuses a changed body, another secret or a missing header', () => {
    expect(verify(signWebhookBody(SECRET, BODY, T), `${BODY} `)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
    expect(verify(signWebhookBody('whsec_other', BODY, T))).toEqual({
      ok: false,
      reason: 'mismatch',
    });
    expect(verify(undefined)).toEqual({ ok: false, reason: 'missing' });
    expect(verify('  ')).toEqual({ ok: false, reason: 'missing' });
  });

  it('refuses timestamps more than five minutes away on either side (replays)', () => {
    expect(verify(signWebhookBody(SECRET, BODY, T - 300))).toMatchObject({ ok: true });
    expect(verify(signWebhookBody(SECRET, BODY, T + 300))).toMatchObject({ ok: true });
    expect(verify(signWebhookBody(SECRET, BODY, T - 301))).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(verify(signWebhookBody(SECRET, BODY, T + 301))).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('accepts any of several v1 values (rotation) and ignores unknown schemes', () => {
    const good = signWebhookBody(SECRET, BODY, T).split(',')[1];
    const other = signWebhookBody('whsec_old', BODY, T).split(',')[1];
    expect(verify(`t=${T},${other},${good},v0=abc`)).toMatchObject({ ok: true });
  });

  it('refuses malformed headers', () => {
    for (const header of [
      'v1=abc',
      `t=${T}`,
      `t=${T},v1=xyz`,
      `t=abc,v1=${'0'.repeat(64)}`,
      `t=${T},t=${T},v1=${'0'.repeat(64)}`,
      `t=${T},nonsense`,
      `t=${T},${Array.from({ length: 6 }, () => `v1=${'0'.repeat(64)}`).join(',')}`,
      'x'.repeat(2000),
    ]) {
      expect(verify(header)).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('makes long random secrets', () => {
    const a = newWebhookSecret();
    expect(a).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(newWebhookSecret()).not.toBe(a);
  });
});
