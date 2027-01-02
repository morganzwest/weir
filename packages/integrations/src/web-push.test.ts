import { createDecipheriv, createECDH, hkdfSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { IntegrationHttpError } from './http';
import {
  encryptPushPayload,
  sendWebPush,
  vapidAuthorization,
  vapidPublicKeyObject,
} from './web-push';

// RFC 8291 Appendix A.
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  uaPublic:
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  authSecret: 'BTBZMqHH6r4Tts7J_aSIgg',
  message:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

/** What a browser does with the body (RFC 8291 §3.4), to check a round trip. */
function decrypt(body: Buffer, uaPrivate: string, authSecret: string): string {
  const salt = body.subarray(0, 16);
  const idlen = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  const ua = createECDH('prime256v1');
  ua.setPrivateKey(Buffer.from(uaPrivate, 'base64url'));
  const secret = ua.computeSecret(asPublic);
  const info = Buffer.concat([
    Buffer.from('WebPush: info\0', 'latin1'),
    ua.getPublicKey(),
    asPublic,
  ]);
  const ikm = Buffer.from(
    hkdfSync('sha256', secret, Buffer.from(authSecret, 'base64url'), info, 32),
  );
  const cek = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), 16),
  );
  const nonce = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'latin1'), 12),
  );
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  expect(plain.at(-1)).toBe(0x02);
  return plain.subarray(0, plain.length - 1).toString('utf8');
}

function vapidPair() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  // Node leaves out leading zero bytes, so about one key in 256 would be too short.
  const scalar = ecdh.getPrivateKey();
  const privateKey = Buffer.concat([Buffer.alloc(32 - scalar.length), scalar]);
  return {
    publicKey: ecdh.getPublicKey().toString('base64url'),
    privateKey: privateKey.toString('base64url'),
  };
}

function browserKeys() {
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  return {
    uaPrivate: ua.getPrivateKey().toString('base64url'),
    keys: {
      p256dh: ua.getPublicKey().toString('base64url'),
      auth: Buffer.alloc(16, 7).toString('base64url'),
    },
  };
}

const NOW = new Date('2026-12-08T10:00:00.000Z');

describe('encryptPushPayload', () => {
  it('matches RFC 8291 Appendix A', () => {
    const body = encryptPushPayload({ p256dh: RFC.uaPublic, auth: RFC.authSecret }, RFC.plaintext, {
      salt: Buffer.from(RFC.salt, 'base64url'),
      senderPrivateKey: RFC.asPrivate,
    });
    expect(body.toString('base64url')).toBe(RFC.message);
    expect(decrypt(body, RFC.uaPrivate, RFC.authSecret)).toBe(RFC.plaintext);
  });

  it('uses a fresh salt and key each time, and the browser can read it', () => {
    const { uaPrivate, keys } = browserKeys();
    const payload = JSON.stringify({
      title: 'Approval needed: Refunds',
      href: '/acme/ws_x/approvals',
    });
    const one = encryptPushPayload(keys, payload);
    const two = encryptPushPayload(keys, payload);
    expect(one.subarray(0, 16).equals(two.subarray(0, 16))).toBe(false);
    expect(decrypt(one, uaPrivate, keys.auth)).toBe(payload);
  });

  it('refuses malformed browser keys and a payload over one record', () => {
    const { keys } = browserKeys();
    expect(() => encryptPushPayload({ ...keys, auth: 'AAAA' }, 'x')).toThrow(IntegrationHttpError);
    expect(() => encryptPushPayload(keys, 'x'.repeat(4096))).toThrow(/too long/);
  });
});

describe('vapidAuthorization', () => {
  it('signs a 12-hour ES256 token for the push service origin', () => {
    const vapid = vapidPair();
    const header = vapidAuthorization(
      new URL('https://fcm.googleapis.com/fcm/send/abc'),
      vapid,
      'https://app.example.com',
      NOW,
    );
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
    expect(match).not.toBeNull();
    const [, h, c, s, k] = match as unknown as string[];
    expect(k).toBe(vapid.publicKey);
    expect(JSON.parse(Buffer.from(h as string, 'base64url').toString())).toEqual({
      typ: 'JWT',
      alg: 'ES256',
    });
    expect(JSON.parse(Buffer.from(c as string, 'base64url').toString())).toEqual({
      aud: 'https://fcm.googleapis.com',
      exp: NOW.getTime() / 1000 + 43_200,
      sub: 'https://app.example.com',
    });
    const ok = verify(
      'sha256',
      Buffer.from(`${h}.${c}`),
      { key: vapidPublicKeyObject(vapid.publicKey), dsaEncoding: 'ieee-p1363' },
      Buffer.from(s as string, 'base64url'),
    );
    expect(ok).toBe(true);
  });
});

describe('sendWebPush', () => {
  const vapid = vapidPair();
  const { keys } = browserKeys();
  const message = (endpoint: string) => ({
    endpoint,
    keys,
    payload: '{"title":"Approval needed","href":"/a/b/approvals"}',
    vapid,
    subject: 'https://weir.morganwest.me',
    ttlSeconds: 86_400,
    now: NOW,
  });

  it('posts the encrypted body with the Web Push headers and no redirects', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    await sendWebPush(message('https://updates.push.services.mozilla.com/wpush/v2/abc'), {
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(null, { status: 201 });
      },
    });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe('https://updates.push.services.mozilla.com/wpush/v2/abc');
    expect(call?.init.redirect).toBe('manual');
    const headers = call?.init.headers as Record<string, string>;
    expect(headers['content-encoding']).toBe('aes128gcm');
    expect(headers.ttl).toBe('86400');
    expect(headers.urgency).toBe('high');
    expect(headers.authorization).toMatch(/^vapid t=.+, k=/);
  });

  it('never calls an endpoint outside the known push services', async () => {
    let called = false;
    const fetch = async () => {
      called = true;
      return new Response(null, { status: 201 });
    };
    for (const endpoint of [
      'https://169.254.169.254/latest',
      'http://fcm.googleapis.com/fcm/send/abc',
      'https://evil.example/fcm.googleapis.com',
      'https://push.services.mozilla.com.evil.example/x',
    ]) {
      await expect(sendWebPush(message(endpoint), { fetch })).rejects.toMatchObject({
        code: 'rejected',
      });
    }
    expect(called).toBe(false);
  });

  it('maps an expired subscription, rate limits and outages', async () => {
    const answer = (status: number) => async () => new Response(null, { status });
    const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';
    await expect(sendWebPush(message(endpoint), { fetch: answer(410) })).rejects.toMatchObject({
      code: 'not_found',
      status: 410,
      retryable: false,
    });
    await expect(sendWebPush(message(endpoint), { fetch: answer(429) })).rejects.toMatchObject({
      retryable: true,
    });
    await expect(sendWebPush(message(endpoint), { fetch: answer(503) })).rejects.toMatchObject({
      retryable: true,
    });
    await expect(sendWebPush(message(endpoint), { fetch: answer(400) })).rejects.toMatchObject({
      code: 'rejected',
      retryable: false,
    });
    await expect(
      sendWebPush(message(endpoint), {
        fetch: async () => {
          throw new TypeError('fetch failed');
        },
      }),
    ).rejects.toMatchObject({ code: 'unavailable', retryable: true });
  });
});
