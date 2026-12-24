// Pure chain verification (FR-92, FR-93). verify() streams rows from the database into a
// ChainVerifier; the ledger page uses verifyEntry() for the per-entry check.
//
// Per entry: seq follows the previous seq (from 1), prev_hash equals the previous entry's stored
// hash (64 zeros for entry 1), ts has millisecond precision, the payload still hashes to
// payload_hash (unless redacted, when the retained digest stands in), and recomputing the §6.5
// formula gives the stored hash. Checking each link against the previous *stored* hash means one
// rewritten entry is reported once (plus the link after it), not as a cascade to the head.

import type {
  LedgerBreak,
  LedgerBreakReason,
  LedgerEntry,
  LedgerVerification,
} from '@weir/schemas';
import { entryHash, GENESIS_HASH, payloadHash } from './hash';

/** The stored fields verification needs. */
export interface ChainEntry {
  seq: number;
  /** Stored `ts` in epoch microseconds (exact). */
  tsMicros: number;
  type: string;
  subjectId: string;
  payload: unknown;
  payloadHash: string;
  prevHash: string;
  hash: string;
  redacted: boolean;
}

export interface ExpectedLink {
  seq?: number;
  prevHash?: string;
}

function safePayloadHash(payload: unknown): string | null {
  try {
    return payloadHash(payload);
  } catch {
    return null;
  }
}

function safeEntryHash(entry: ChainEntry, tsEpochMs: number): string | null {
  try {
    return entryHash({
      prevHash: entry.prevHash,
      seq: entry.seq,
      tsEpochMs,
      type: entry.type,
      subjectId: entry.subjectId,
      payloadHash: entry.payloadHash,
    });
  } catch {
    return null;
  }
}

/** Every check that fails for `entry`, in a stable order. Empty when the entry verifies. */
export function checkEntry(entry: ChainEntry, expected: ExpectedLink = {}): LedgerBreakReason[] {
  const reasons: LedgerBreakReason[] = [];
  if (expected.seq !== undefined && entry.seq !== expected.seq) {
    reasons.push('seq_gap');
  }
  if (expected.prevHash !== undefined && entry.prevHash !== expected.prevHash) {
    reasons.push('prev_hash_mismatch');
  }
  if (entry.tsMicros % 1000 !== 0) {
    reasons.push('ts_precision');
  }
  if (!entry.redacted && safePayloadHash(entry.payload) !== entry.payloadHash) {
    reasons.push('payload_hash_mismatch');
  }
  // ledger_append() hashes the epoch-ms value of a millisecond-truncated ts.
  if (safeEntryHash(entry, Math.round(entry.tsMicros / 1000)) !== entry.hash) {
    reasons.push('hash_mismatch');
  }
  return reasons;
}

/** Accumulates verification over entries pushed in seq order. */
export class ChainVerifier {
  private count = 0;
  private failures = 0;
  private anchor: string | null = null;
  private head: string | null = null;
  private headSeq: number | null = null;
  private firstBreak: LedgerBreak | null = null;

  push(entry: ChainEntry): void {
    const reasons = checkEntry(entry, {
      seq: this.headSeq === null ? 1 : this.headSeq + 1,
      prevHash: this.head ?? GENESIS_HASH,
    });
    if (this.count === 0) {
      this.anchor = entry.prevHash;
    }
    if (reasons.length > 0) {
      this.failures += 1;
      this.firstBreak ??= { seq: entry.seq, reasons };
    }
    this.count += 1;
    this.head = entry.hash;
    this.headSeq = entry.seq;
  }

  /** Entries pushed so far. */
  get checked(): number {
    return this.count;
  }

  result(): LedgerVerification {
    return {
      ok: this.failures === 0,
      count: this.count,
      failures: this.failures,
      head: this.head,
      headSeq: this.headSeq,
      anchor: this.anchor,
      firstBreak: this.firstBreak,
    };
  }
}

/**
 * Per-entry verification for the entry sheet (FR-93): payload digest and entry hash, plus the
 * link to `previousHash` when given (GENESIS_HASH for entry 1).
 */
export function verifyEntry(
  entry: LedgerEntry,
  previousHash?: string,
): { ok: boolean; reasons: LedgerBreakReason[] } {
  const reasons = checkEntry(
    {
      seq: entry.seq,
      tsMicros: Date.parse(entry.ts) * 1000,
      type: entry.type,
      subjectId: entry.subject.id,
      payload: entry.payload,
      payloadHash: entry.payloadHash,
      prevHash: entry.prevHash,
      hash: entry.hash,
      redacted: entry.redacted,
    },
    previousHash === undefined ? {} : { prevHash: previousHash },
  );
  return { ok: reasons.length === 0, reasons };
}
