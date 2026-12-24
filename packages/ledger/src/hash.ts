// Ledger hashing (SPEC §6.5). The database computes `hash` inside ledger_append() with pgcrypto;
// this module computes the same formula in the application to verify chains (FR-92, FR-93) and
// computes `payload_hash`, which only the application can (JCS has no SQL implementation).

import { createHash } from 'node:crypto';
import { canonicalize } from './jcs';

/** `prev_hash` of the first entry in every workspace chain: 64 zeros (SPEC §6.5). */
export const GENESIS_HASH = '0'.repeat(64);

const HEX_DIGEST = /^[0-9a-f]{64}$/;

/** Lower-case hex SHA-256 of the UTF-8 encoding of `text`. */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** `payload_hash = sha256_hex(JCS(payload))` (SPEC §6.5). Throws CanonicalizeError for non-JSON. */
export function payloadHash(payload: unknown): string {
  return sha256Hex(canonicalize(payload));
}

/** The fields the §6.5 entry hash covers. */
export interface EntryHashFields {
  prevHash: string;
  seq: number;
  /** `ts` as integer milliseconds since the Unix epoch. */
  tsEpochMs: number;
  type: string;
  subjectId: string;
  payloadHash: string;
}

function assertFields(f: EntryHashFields): void {
  if (!Number.isSafeInteger(f.seq) || f.seq < 1) {
    throw new RangeError('seq must be a positive integer.');
  }
  if (!Number.isSafeInteger(f.tsEpochMs)) {
    throw new RangeError('tsEpochMs must be an integer number of milliseconds.');
  }
  if (!HEX_DIGEST.test(f.prevHash) || !HEX_DIGEST.test(f.payloadHash)) {
    throw new RangeError('prevHash and payloadHash must be lower-case SHA-256 hex digests.');
  }
}

/** `prev_hash|seq|ts_epoch_ms|type|subject_id|payload_hash`, the exact text that is hashed. */
export function entryHashInput(f: EntryHashFields): string {
  assertFields(f);
  return [f.prevHash, f.seq, f.tsEpochMs, f.type, f.subjectId, f.payloadHash].join('|');
}

/** `hash = sha256_hex(prev_hash || '|' || seq || '|' || ts_epoch_ms || '|' || type || '|' || subject_id || '|' || payload_hash)`. */
export function entryHash(f: EntryHashFields): string {
  return sha256Hex(entryHashInput(f));
}
