// SPEC §6.5 hash formula against fixed fixtures. The expected digests were produced outside this
// code (`printf '%s' '<input>' | sha256sum`), so a change to the formula, separator, field order
// or encoding fails here.

import { describe, expect, it } from 'vitest';
import { entryHash, entryHashInput, GENESIS_HASH, payloadHash, sha256Hex } from './hash';

const SUBJECT_EVT = 'evt_01kbmz1tj4fz3t0j3w1q2n5x7h';
const SUBJECT_WS = 'ws_01kbmz1tj4fz3t0j3w1q2n5x7j';

const FIXTURES = {
  payloadAB: '768ca668c0f84dd39bf269e25c9a3f0af4812e41026b6fead9a2666078ef16f6',
  payloadEmpty: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
  payloadUnicode: '6ce169a994bc2a64aadfad45174de1de734285d17a4fc1f636680d8459e1e600',
  entry1: 'a0e24eda07d13e92225db6e8520c4299af30633b7c4a08fd98404ec747ced102',
  entry2: '94395c886b0ee30b5b4ca6131bcef189a268c4af7c31ea0f61d93cd825eb0aa9',
} as const;

describe('payloadHash', () => {
  it('is sha256_hex of the JCS form, so key order does not matter', () => {
    expect(payloadHash({ b: 2, a: 'x' })).toBe(FIXTURES.payloadAB);
    expect(payloadHash({ a: 'x', b: 2 })).toBe(FIXTURES.payloadAB);
  });

  it('hashes an empty payload as {}', () => {
    expect(payloadHash({})).toBe(FIXTURES.payloadEmpty);
  });

  it('hashes non-ASCII text as UTF-8', () => {
    expect(payloadHash({ note: '€ 😀', name: 'Zoë' })).toBe(FIXTURES.payloadUnicode);
  });
});

describe('entryHash (SPEC §6.5)', () => {
  const first = {
    prevHash: GENESIS_HASH,
    seq: 1,
    tsEpochMs: 1796433663113,
    type: 'event.received',
    subjectId: SUBJECT_EVT,
    payloadHash: FIXTURES.payloadAB,
  };

  it('starts every chain from 64 zeros', () => {
    expect(GENESIS_HASH).toBe('0'.repeat(64));
  });

  it('joins the six fields with | in SPEC order', () => {
    expect(entryHashInput(first)).toBe(
      `${'0'.repeat(64)}|1|1796433663113|event.received|${SUBJECT_EVT}|${FIXTURES.payloadAB}`,
    );
  });

  it('matches the fixture for a genesis entry', () => {
    expect(entryHash(first)).toBe(FIXTURES.entry1);
  });

  it('chains the next entry from the previous hash', () => {
    expect(
      entryHash({
        prevHash: FIXTURES.entry1,
        seq: 2,
        tsEpochMs: 1796433663114,
        type: 'ledger.verified',
        subjectId: SUBJECT_WS,
        payloadHash: FIXTURES.payloadEmpty,
      }),
    ).toBe(FIXTURES.entry2);
  });

  it.each([
    ['prevHash', { prevHash: FIXTURES.entry2 }],
    ['seq', { seq: 2 }],
    ['tsEpochMs', { tsEpochMs: 1796433663112 }],
    ['type', { type: 'event.blocked' }],
    ['subjectId', { subjectId: 'evt_01kbmz1tj4fz3t0j3w1q2n5x7k' }],
    ['payloadHash', { payloadHash: FIXTURES.payloadEmpty }],
  ])('changes when %s changes', (_field, change) => {
    expect(entryHash({ ...first, ...change })).not.toBe(FIXTURES.entry1);
  });

  it('rejects inputs the database could not have hashed', () => {
    expect(() => entryHash({ ...first, seq: 0 })).toThrow(RangeError);
    expect(() => entryHash({ ...first, seq: 1.5 })).toThrow(RangeError);
    expect(() => entryHash({ ...first, tsEpochMs: 1.5 })).toThrow(RangeError);
    expect(() => entryHash({ ...first, prevHash: 'abc' })).toThrow(RangeError);
    expect(() => entryHash({ ...first, payloadHash: 'ABC' })).toThrow(RangeError);
  });
});

describe('sha256Hex', () => {
  it('returns lower-case hex of the UTF-8 bytes', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});
