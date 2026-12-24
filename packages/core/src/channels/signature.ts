// Webhook signatures (SPEC FR-113, SEC-08, D-124): `Weir-Signature: t=<unix seconds>,v1=<hex>`,
// HMAC-SHA256 with the endpoint's secret over `{t}.{raw body}`. A delivery is accepted when its
// timestamp is within the tolerance of now (either side) and any `v1` matches in constant time;
// several `v1` values let a sender sign with the old and the new secret while it rotates. Pure.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** The header, lower-cased as Node delivers it. */
export const SIGNATURE_HEADER = 'weir-signature';

/** FR-113: five minutes either side. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

const MAX_HEADER_CHARS = 1_000;
const MAX_SIGNATURES = 5;
const HEX_SHA256 = /^[0-9a-f]{64}$/;

/** Why a delivery's signature was refused (logged and counted, never sent back in detail). */
export type SignatureFailure = 'missing' | 'malformed' | 'expired' | 'mismatch';

export type SignatureVerdict =
  | { ok: true; timestamp: number }
  | { ok: false; reason: SignatureFailure };

/** A new endpoint secret: `whsec_` and 32 random bytes in base64url (D-124). */
export function newWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

const hmac = (secret: string, timestamp: number, body: string | Uint8Array): Buffer =>
  createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();

/** The header value for `body` signed at `timestamp` (unix seconds). Used by senders and tests. */
export function signWebhookBody(
  secret: string,
  body: string | Uint8Array,
  timestamp: number,
): string {
  return `t=${timestamp},v1=${hmac(secret, timestamp, body).toString('hex')}`;
}

function parseHeader(header: string): { timestamp: number; signatures: Buffer[] } | null {
  if (header.length > MAX_HEADER_CHARS) return null;
  let timestamp: number | null = null;
  const signatures: Buffer[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) return null;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') {
      if (timestamp !== null || !/^\d{1,12}$/.test(value)) return null;
      timestamp = Number(value);
    } else if (key === 'v1') {
      if (!HEX_SHA256.test(value) || signatures.length >= MAX_SIGNATURES) return null;
      signatures.push(Buffer.from(value, 'hex'));
    }
    // Unknown schemes (v0, future versions) are ignored, as senders may add them.
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

/** Checks a delivery's `Weir-Signature` header against the raw body. */
export function verifyWebhookSignature(input: {
  secret: string;
  header: string | undefined;
  body: string | Uint8Array;
  now: Date;
  toleranceSeconds?: number;
}): SignatureVerdict {
  const header = input.header?.trim();
  if (!header) return { ok: false, reason: 'missing' };
  const parsed = parseHeader(header);
  if (!parsed) return { ok: false, reason: 'malformed' };
  const tolerance = input.toleranceSeconds ?? SIGNATURE_TOLERANCE_SECONDS;
  const nowSeconds = Math.floor(input.now.getTime() / 1000);
  if (Math.abs(nowSeconds - parsed.timestamp) > tolerance) return { ok: false, reason: 'expired' };
  const expected = hmac(input.secret, parsed.timestamp, input.body);
  // Every candidate is compared, so the time taken does not say which one matched.
  let matched = false;
  for (const signature of parsed.signatures) {
    if (timingSafeEqual(signature, expected)) matched = true;
  }
  return matched ? { ok: true, timestamp: parsed.timestamp } : { ok: false, reason: 'mismatch' };
}
