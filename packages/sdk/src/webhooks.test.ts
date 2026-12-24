import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signWebhook, verifyWebhookSignature } from './webhooks';

const SECRET = 'whsec_test_secret';
const BODY = '{"reservationId":"AA-1"}';
const NOW = new Date('2026-12-06T10:00:00Z');
const T = Math.floor(NOW.getTime() / 1000);

describe('webhook signatures', () => {
  it('signs as the platform does: HMAC-SHA256 over "{t}.{body}"', async () => {
    const expected = createHmac('sha256', SECRET).update(`${T}.${BODY}`).digest('hex');
    expect(await signWebhook(SECRET, BODY, T)).toBe(`t=${T},v1=${expected}`);
    expect(await signWebhook(SECRET, new TextEncoder().encode(BODY), T)).toBe(
      `t=${T},v1=${expected}`,
    );
  });

  it('verifies, accepting any v1 during a secret rotation', async () => {
    const header = await signWebhook(SECRET, BODY, T);
    expect(await verifyWebhookSignature({ secret: SECRET, header, body: BODY, now: NOW })).toEqual({
      ok: true,
      timestamp: T,
    });
    const old = (await signWebhook('whsec_old', BODY, T)).split(',')[1];
    const rotated = `${header.split(',')[0]},${old},${header.split(',')[1]}`;
    expect(
      (await verifyWebhookSignature({ secret: SECRET, header: rotated, body: BODY, now: NOW })).ok,
    ).toBe(true);
  });

  it('refuses missing, malformed, expired and mismatched signatures', async () => {
    const header = await signWebhook(SECRET, BODY, T);
    const check = (h: string | undefined, body = BODY, now = NOW) =>
      verifyWebhookSignature({ secret: SECRET, header: h, body, now });
    expect(await check(undefined)).toEqual({ ok: false, reason: 'missing' });
    expect(await check('t=abc,v1=00')).toEqual({ ok: false, reason: 'malformed' });
    expect(await check(header, BODY, new Date(NOW.getTime() + 301_000))).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(await check(header, `${BODY} `)).toEqual({ ok: false, reason: 'mismatch' });
  });
});
