// API key secrets (SEC-04, D-86): generation, hashing and constant-time comparison. The secret is
// shown once at creation; only its SHA-256 and its 12-character prefix are stored.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { API_KEY_ALPHABET, API_KEY_RANDOM_LENGTH, API_KEY_TAG } from '@weir/schemas';

/** Source of random bytes; tests inject a fixed one. */
export type RandomBytes = (size: number) => Uint8Array;

/**
 * A new secret: `cdt_` + 40 characters of a 32-letter alphabet. Each random byte gives one
 * character from its low five bits; 256 is a multiple of 32, so there is no modulo bias.
 */
export function generateApiKeySecret(random: RandomBytes = randomBytes): string {
  const bytes = random(API_KEY_RANDOM_LENGTH);
  let body = '';
  for (let i = 0; i < API_KEY_RANDOM_LENGTH; i++) {
    body += API_KEY_ALPHABET.charAt((bytes[i] ?? 0) & 31);
  }
  return `${API_KEY_TAG}${body}`;
}

/** Lower-case hex SHA-256 of the whole secret, as stored in `api_keys.secret_hash`. */
export function hashApiKeySecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

const HEX_SHA256 = /^[0-9a-f]{64}$/;

/**
 * True if `secret` hashes to `storedHash`. The digests are compared with timingSafeEqual, so the
 * time taken does not depend on how many leading bytes match.
 */
export function secretMatchesHash(secret: string, storedHash: string): boolean {
  const presented = createHash('sha256').update(secret, 'utf8').digest();
  const stored = HEX_SHA256.test(storedHash) ? Buffer.from(storedHash, 'hex') : null;
  // Compare against the presented digest itself when the stored hash is unusable, so the work done
  // is the same, then refuse.
  const equal = timingSafeEqual(presented, stored ?? presented);
  return stored !== null && equal;
}
