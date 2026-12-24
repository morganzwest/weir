// Inbound webhook signatures (SPEC FR-113, SEC-08, D-124): `Weir-Signature: t=<unix seconds>,
// v1=<hex>`, HMAC-SHA256 with the endpoint's secret over `{t}.{raw body}`. Senders sign with
// `signWebhook`; `verifyWebhookSignature` applies the same rules as the platform (five minutes
// either side, any `v1` may match, compared in constant time). Web Crypto only, so it runs in
// Node 20+, Deno, Bun and edge runtimes.

export const SIGNATURE_HEADER = 'Weir-Signature';
export const SIGNATURE_TOLERANCE_SECONDS = 300;

const MAX_HEADER_CHARS = 1_000;
const MAX_SIGNATURES = 5;
const HEX_SHA256 = /^[0-9a-f]{64}$/;

export type SignatureFailure = 'missing' | 'malformed' | 'expired' | 'mismatch';
export type SignatureVerdict =
  | { ok: true; timestamp: number }
  | { ok: false; reason: SignatureFailure };

const encoder = new TextEncoder();

async function hmacHex(secret: string, timestamp: number, body: string | Uint8Array) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const prefix = encoder.encode(`${timestamp}.`);
  const bytes = typeof body === 'string' ? encoder.encode(body) : body;
  const message = new Uint8Array(prefix.length + bytes.length);
  message.set(prefix, 0);
  message.set(bytes, prefix.length);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The `Weir-Signature` value for `body` (the exact bytes sent) at `timestamp` (unix seconds). */
export async function signWebhook(
  secret: string,
  body: string | Uint8Array,
  timestamp: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  return `t=${timestamp},v1=${await hmacHex(secret, timestamp, body)}`;
}

function parseHeader(header: string): { timestamp: number; signatures: string[] } | null {
  if (header.length > MAX_HEADER_CHARS) return null;
  let timestamp: number | null = null;
  const signatures: string[] = [];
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
      signatures.push(value);
    }
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

/** Constant-time comparison of two equal-length hex strings. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Checks a `Weir-Signature` header against the raw body, as the platform does. */
export async function verifyWebhookSignature(input: {
  secret: string;
  header: string | null | undefined;
  body: string | Uint8Array;
  now?: Date;
  toleranceSeconds?: number;
}): Promise<SignatureVerdict> {
  const header = input.header?.trim();
  if (!header) return { ok: false, reason: 'missing' };
  const parsed = parseHeader(header);
  if (!parsed) return { ok: false, reason: 'malformed' };
  const tolerance = input.toleranceSeconds ?? SIGNATURE_TOLERANCE_SECONDS;
  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000);
  if (Math.abs(nowSeconds - parsed.timestamp) > tolerance) return { ok: false, reason: 'expired' };
  const expected = await hmacHex(input.secret, parsed.timestamp, input.body);
  let matched = false;
  for (const signature of parsed.signatures) {
    if (sameHex(signature, expected)) matched = true;
  }
  return matched ? { ok: true, timestamp: parsed.timestamp } : { ok: false, reason: 'mismatch' };
}
