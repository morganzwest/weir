// Pure parts of hybrid retrieval (SPEC FR-52, D-122): query words, the tsquery text and RRF.

import { RETRIEVAL } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { fuseRanks, queryTerms, tsQueryText } from './retrieve';

describe('queryTerms', () => {
  it('keeps distinct lower-case words of letters and digits only', () => {
    expect(queryTerms("Can I check-in at 09:00? It's Ørsted's: 'x' | !y & z")).toEqual([
      'can',
      'i',
      'check',
      'in',
      'at',
      '09',
      '00',
      'it',
      's',
      'ørsted',
      'x',
      'y',
      'z',
    ]);
    expect(queryTerms('Check CHECK check')).toEqual(['check']);
    expect(queryTerms('  ?! ')).toEqual([]);
  });

  it('caps the number of words', () => {
    const many = Array.from({ length: 100 }, (_, i) => `w${i}`).join(' ');
    expect(queryTerms(many)).toHaveLength(RETRIEVAL.maxQueryTerms);
  });
});

describe('tsQueryText', () => {
  it('ORs quoted words, so no tsquery syntax can be injected', () => {
    expect(tsQueryText(['early', 'check'])).toBe("'early' | 'check'");
    expect(tsQueryText(queryTerms("a' & !b:* | (c)"))).toBe("'a' | 'b' | 'c'");
  });
});

describe('fuseRanks', () => {
  it('scores 1 / (k + rank) summed over lists, normalised to the best possible', () => {
    const fused = fuseRanks([
      ['a', 'b', 'c'],
      ['b', 'a', 'd'],
    ]);
    expect(fused.map((f) => f.id)).toEqual(['a', 'b', 'c', 'd']);
    // a and b tie on raw score (1/61 + 1/62); ties break by ID.
    expect(fused[0]?.score).toBeCloseTo((1 / 61 + 1 / 62) / (2 / 61), 10);
    expect(fused[0]?.ranks).toEqual([1, 2]);
    expect(fused[2]).toMatchObject({ id: 'c', ranks: [3, null] });
    expect(fused[3]).toMatchObject({ id: 'd', ranks: [null, 3] });
  });

  it('gives 1 to the first of every list that ran, ignoring empty lists', () => {
    expect(fuseRanks([['a', 'b'], ['a']])[0]).toMatchObject({ id: 'a', score: 1 });
    const [x, y, ...rest] = fuseRanks([[], ['x', 'y']]);
    expect(x).toEqual({ id: 'x', score: 1, ranks: [null, 1] });
    expect(y).toMatchObject({ id: 'y', ranks: [null, 2] });
    expect(y?.score).toBeCloseTo(61 / 62, 12);
    expect(rest).toEqual([]);
    expect(fuseRanks([[], []])).toEqual([]);
  });

  it('counts an ID once per list', () => {
    const [only] = fuseRanks([['a', 'a']]);
    expect(only).toMatchObject({ id: 'a', score: 1, ranks: [1] });
  });
});
