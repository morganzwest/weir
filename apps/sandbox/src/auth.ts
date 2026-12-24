// Shared-secret check for POST /execute (SPEC §7.5). The engine sends
// `Authorization: Bearer <SANDBOX_SECRET>`. Both sides are hashed to fixed-length SHA-256 digests
// and compared with timingSafeEqual, so neither the secret's content nor its length leaks through
// response timing.

import { createHash, timingSafeEqual } from 'node:crypto';

const BEARER = /^Bearer[ ]+(\S+)[ ]*$/i;

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

export type SecretCheck = (authorization: string | undefined) => boolean;

/** Returns a function that is true only when the header carries exactly `secret`. */
export function createSecretCheck(secret: string): SecretCheck {
  const expected = digest(secret);
  return (authorization) => {
    const presented = authorization ? BEARER.exec(authorization)?.[1] : undefined;
    // Hash and compare even when the header is missing or malformed, so every path costs the same.
    const equal = timingSafeEqual(digest(presented ?? ''), expected);
    return presented !== undefined && equal;
  };
}
