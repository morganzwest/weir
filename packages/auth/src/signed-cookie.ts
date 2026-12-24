// Reads a cookie value Better Auth signed with its secret (better-call's format: `value.signature`,
// the signature a base64 HMAC-SHA-256 of the value). The console uses it to recognise the pending
// two-factor challenge on the server without consuming it (auth.md §4). Constant-time compare.

import { createHmac, timingSafeEqual } from 'node:crypto';

/** The signed value, or null when the cookie is missing, malformed or signed with another secret. */
export function unsignCookieValue(
  cookie: string | null | undefined,
  secret: string,
): string | null {
  if (!cookie) return null;
  const at = cookie.lastIndexOf('.');
  if (at < 1) return null;
  const value = cookie.slice(0, at);
  const signature = cookie.slice(at + 1);
  if (signature.length !== 44 || !signature.endsWith('=')) return null;
  const expected = createHmac('sha256', secret).update(value).digest();
  const given = Buffer.from(signature, 'base64');
  if (given.length !== expected.length) return null;
  return timingSafeEqual(given, expected) ? value : null;
}
