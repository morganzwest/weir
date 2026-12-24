import type { LedgerEntry } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { entryHash, GENESIS_HASH, payloadHash } from './hash';
import { type ChainEntry, ChainVerifier, checkEntry, verifyEntry } from './verifier';

const T0_MS = 1796433663113;

/** Builds a valid in-memory chain the way ledger_append() would. */
function chain(length: number): ChainEntry[] {
  const entries: ChainEntry[] = [];
  let prevHash = GENESIS_HASH;
  for (let seq = 1; seq <= length; seq += 1) {
    const payload = { n: seq, note: 'Zoë €' };
    const fields = {
      prevHash,
      seq,
      tsEpochMs: T0_MS + seq,
      type: 'event.received',
      subjectId: `evt_${seq}`,
      payloadHash: payloadHash(payload),
    };
    const hash = entryHash(fields);
    entries.push({
      seq,
      tsMicros: fields.tsEpochMs * 1000,
      type: fields.type,
      subjectId: fields.subjectId,
      payload,
      payloadHash: fields.payloadHash,
      prevHash,
      hash,
      redacted: false,
    });
    prevHash = hash;
  }
  return entries;
}

function run(entries: ChainEntry[]) {
  const verifier = new ChainVerifier();
  for (const entry of entries) verifier.push(entry);
  return verifier.result();
}

function at(entries: ChainEntry[], seq: number): ChainEntry {
  const entry = entries[seq - 1];
  if (!entry) throw new Error(`no entry ${seq}`);
  return entry;
}

describe('ChainVerifier', () => {
  it('reports count, head, anchor and no break for an intact chain', () => {
    const entries = chain(5);
    expect(run(entries)).toEqual({
      ok: true,
      count: 5,
      failures: 0,
      head: at(entries, 5).hash,
      headSeq: 5,
      anchor: GENESIS_HASH,
      firstBreak: null,
    });
  });

  it('treats an empty ledger as intact with no head or anchor', () => {
    expect(run([])).toEqual({
      ok: true,
      count: 0,
      failures: 0,
      head: null,
      headSeq: null,
      anchor: null,
      firstBreak: null,
    });
  });

  it('detects a changed payload on an unredacted entry', () => {
    const entries = chain(4);
    at(entries, 3).payload = { n: 3, note: 'changed' };
    const result = run(entries);
    expect(result.ok).toBe(false);
    expect(result.failures).toBe(1);
    expect(result.firstBreak).toEqual({ seq: 3, reasons: ['payload_hash_mismatch'] });
  });

  it('verifies a redacted entry through its retained payload digest', () => {
    const entries = chain(3);
    const redacted = at(entries, 2);
    redacted.payload = { redacted: true, reason: 'dsar', by: {}, at: 'x' };
    redacted.redacted = true;
    expect(run(entries).ok).toBe(true);
  });

  it('detects a rewritten hash at that entry and the broken link after it', () => {
    const entries = chain(4);
    at(entries, 2).hash = 'f'.repeat(64);
    const result = run(entries);
    expect(result.failures).toBe(2);
    expect(result.firstBreak).toEqual({ seq: 2, reasons: ['hash_mismatch'] });
    expect(result.head).toBe(at(entries, 4).hash);
  });

  it('detects a rewritten field that the hash covers', () => {
    const entries = chain(3);
    at(entries, 2).type = 'event.blocked';
    expect(run(entries).firstBreak).toEqual({ seq: 2, reasons: ['hash_mismatch'] });
  });

  it('detects a missing entry as a gap and a broken link', () => {
    const entries = chain(5).filter((e) => e.seq !== 3);
    const result = run(entries);
    expect(result.count).toBe(4);
    expect(result.failures).toBe(1);
    expect(result.firstBreak).toEqual({ seq: 4, reasons: ['seq_gap', 'prev_hash_mismatch'] });
  });

  it('requires the chain to start at seq 1 from the genesis hash', () => {
    const entries = chain(3).slice(1);
    const result = run(entries);
    expect(result.firstBreak).toEqual({ seq: 2, reasons: ['seq_gap', 'prev_hash_mismatch'] });
    expect(result.anchor).toBe(at(chain(3), 1).hash);
  });

  it('detects a timestamp moved by less than a millisecond', () => {
    const entries = chain(2);
    at(entries, 2).tsMicros += 1;
    expect(run(entries).firstBreak).toEqual({ seq: 2, reasons: ['ts_precision'] });
  });

  it('counts an unhashable payload as a payload mismatch instead of throwing', () => {
    const entries = chain(1);
    at(entries, 1).payload = { bad: Number.NaN };
    expect(run(entries).firstBreak).toEqual({ seq: 1, reasons: ['payload_hash_mismatch'] });
  });
});

describe('checkEntry', () => {
  it('skips link checks when nothing is expected', () => {
    const entry = at(chain(3), 3);
    expect(checkEntry(entry)).toEqual([]);
  });
});

describe('verifyEntry (FR-93)', () => {
  const [first] = chain(1);
  if (!first) throw new Error('fixture');
  const entry: LedgerEntry = {
    orgId: 'org_x',
    workspaceId: 'ws_x',
    seq: 1,
    ts: new Date(first.tsMicros / 1000).toISOString(),
    type: first.type,
    actor: { kind: 'system', id: 'test', label: 'Test' },
    subject: { kind: 'event', id: first.subjectId },
    correlationId: null,
    summary: 'Received',
    payload: first.payload as Record<string, unknown>,
    payloadHash: first.payloadHash,
    prevHash: first.prevHash,
    hash: first.hash,
    redacted: false,
  };

  it('passes an untouched entry', () => {
    expect(verifyEntry(entry)).toEqual({ ok: true, reasons: [] });
    expect(verifyEntry(entry, GENESIS_HASH)).toEqual({ ok: true, reasons: [] });
  });

  it('fails an entry whose summary is intact but payload changed', () => {
    expect(verifyEntry({ ...entry, payload: { n: 2 } })).toEqual({
      ok: false,
      reasons: ['payload_hash_mismatch'],
    });
  });

  it('fails an entry that does not link to the given previous hash', () => {
    expect(verifyEntry(entry, 'a'.repeat(64)).reasons).toEqual(['prev_hash_mismatch']);
  });
});
