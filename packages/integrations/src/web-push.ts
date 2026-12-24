// Web Push (D-282): one encrypted message to one browser through its push service (RFC 8030), with
// a VAPID signature (RFC 8292) and `aes128gcm` message encryption (RFC 8291), on node:crypto only.
// The endpoint is checked against the known push services before every call, redirects are never
// followed and the push service's answer is never read beyond its status. Errors carry a code and
// the status, never an endpoint, a key or the payload.

import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  randomBytes,
  sign,
} from 'node:crypto';
import { parsePushEndpoint } from '@weir/schemas';
import { type CallOptions, type FetchLike, IntegrationHttpError } from './http';

export interface PushKeys {
  /** The browser's P-256 public key, base64url (65 bytes uncompressed). */
  p256dh: string;
  /** The browser's 16-byte auth secret, base64url. */
  auth: string;
}

export interface VapidKeys {
  /** 65-byte uncompressed P-256 public key, base64url. */
  publicKey: string;
  /** 32-byte private scalar, base64url. */
  privateKey: string;
}

const b64 = (value: string) => Buffer.from(value, 'base64url');

/** RFC 8291 §4: the record size of the single record Weir sends. */
const RECORD_SIZE = 4096;

export interface EncryptOptions {
  /** Tests only: a fixed 16-byte salt. */
  salt?: Buffer;
  /** Tests only: a fixed sender key pair (base64url private scalar). */
  senderPrivateKey?: string;
}

/**
 * Encrypts `payload` for the browser with `keys` (RFC 8291 §3 and §4, one record, no padding):
 * the body of a Web Push request with `Content-Encoding: aes128gcm`.
 */
export function encryptPushPayload(
  keys: PushKeys,
  payload: string,
  options: EncryptOptions = {},
): Buffer {
  const uaPublic = b64(keys.p256dh);
  const authSecret = b64(keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04 || authSecret.length !== 16) {
    throw new IntegrationHttpError('rejected', 'The browser subscription keys are not valid.');
  }
  const sender = createECDH('prime256v1');
  if (options.senderPrivateKey) sender.setPrivateKey(b64(options.senderPrivateKey));
  else sender.generateKeys();
  const asPublic = sender.getPublicKey();
  const ecdhSecret = sender.computeSecret(uaPublic);
  const salt = options.salt ?? randomBytes(16);

  // IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info" || 0x00 || ua_public || as_public, 32).
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), 16),
  );
  const nonce = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'latin1'), 12),
  );

  // One record: the payload followed by the last-record delimiter 0x02.
  const plaintext = Buffer.concat([Buffer.from(payload, 'utf8'), Buffer.from([0x02])]);
  if (plaintext.length + 16 > RECORD_SIZE) {
    throw new IntegrationHttpError('rejected', 'The browser alert is too long.');
  }
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, ciphertext]);
}

/** The VAPID private key as a KeyObject (the JWK needs the public point too). */
function vapidPrivateKey(keys: VapidKeys) {
  const pub = b64(keys.publicKey);
  if (pub.length !== 65 || pub[0] !== 0x04 || b64(keys.privateKey).length !== 32) {
    throw new IntegrationHttpError('rejected', 'The VAPID keys are not valid.');
  }
  return createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: keys.privateKey,
      x: pub.subarray(1, 33).toString('base64url'),
      y: pub.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  });
}

/** The VAPID public key as a KeyObject, for tests that verify a signature. */
export function vapidPublicKeyObject(publicKey: string) {
  const pub = b64(publicKey);
  return createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: pub.subarray(1, 33).toString('base64url'),
      y: pub.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  });
}

/**
 * The `Authorization` header of RFC 8292 §3: `vapid t=<ES256 JWT>, k=<public key>`. The token is
 * for the endpoint's origin, valid for 12 hours from `now`, and names `subject` as the contact.
 */
export function vapidAuthorization(
  endpoint: URL,
  keys: VapidKeys,
  subject: string,
  now: Date,
): string {
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const claims = Buffer.from(
    JSON.stringify({
      aud: endpoint.origin,
      exp: Math.floor(now.getTime() / 1000) + 12 * 3600,
      sub: subject,
    }),
  ).toString('base64url');
  const input = `${header}.${claims}`;
  const signature = sign('sha256', Buffer.from(input), {
    key: vapidPrivateKey(keys),
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  return `vapid t=${input}.${signature}, k=${keys.publicKey}`;
}

export interface WebPushMessage {
  endpoint: string;
  keys: PushKeys;
  /** Text the service worker receives (JSON: a title and a link, D-282). */
  payload: string;
  vapid: VapidKeys;
  /** `https://…` or `mailto:…`: who the push service may contact. */
  subject: string;
  /** Seconds the push service keeps it for an offline device. */
  ttlSeconds: number;
  now: Date;
}

const codeOf = (status: number) => {
  if (status === 404 || status === 410) return 'not_found' as const;
  if (status === 401) return 'unauthorized' as const;
  if (status === 403) return 'forbidden' as const;
  if (status === 429) return 'rate_limited' as const;
  if (status >= 500) return 'unavailable' as const;
  return 'rejected' as const;
};

/**
 * Sends one Web Push message. Throws IntegrationHttpError: `not_found` (404, 410) when the browser
 * subscription has expired, `retryable` for 429, 5xx and network failures.
 */
export async function sendWebPush(
  message: WebPushMessage,
  options: CallOptions = {},
): Promise<void> {
  const url = parsePushEndpoint(message.endpoint);
  if (!url) throw new IntegrationHttpError('rejected', 'The push service is not allowed.');
  const body = encryptPushPayload(message.keys, message.payload);
  const doFetch = options.fetch ?? (globalThis.fetch as FetchLike);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 10_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await doFetch(url.toString(), {
      method: 'POST',
      headers: {
        authorization: vapidAuthorization(url, message.vapid, message.subject, message.now),
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: String(message.ttlSeconds),
        urgency: 'high',
      },
      body: new Uint8Array(body),
      redirect: 'manual',
      signal,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new IntegrationHttpError('unavailable', 'The push service could not be reached.', {
      cause: error,
    });
  }
  // Drain the body so the connection is reused; never read it.
  await response.arrayBuffer().catch(() => undefined);
  if (response.status >= 200 && response.status < 300) return;
  const code = response.status < 400 ? 'rejected' : codeOf(response.status);
  const retryAfter = Number(response.headers.get('retry-after'));
  throw new IntegrationHttpError(code, `The push service answered HTTP ${response.status}.`, {
    status: response.status,
    retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
  });
}
