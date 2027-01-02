import { describe, expect, it } from 'vitest';
import { chunkText } from './chunk';
import { estimateTokens } from './tokens';

const words = (n: number, word = 'policy') => Array.from({ length: n }, () => word).join(' ');

describe('estimateTokens', () => {
  it('counts a token per four characters, rounding up', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abc')).toBe(1);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
  });
});

describe('chunkText (FR-51)', () => {
  it('returns nothing for blank text', () => {
    expect(chunkText('  \n\n ', { title: 'Empty' })).toEqual([]);
  });

  it('keeps a short document without headings as one chunk titled after the document', () => {
    const chunks = chunkText('Quiet hours are 22:00 to 08:00.', { title: 'House rules' });
    expect(chunks).toEqual([
      {
        ordinal: 0,
        title: 'House rules',
        text: 'Quiet hours are 22:00 to 08:00.',
        tokens: estimateTokens('Quiet hours are 22:00 to 08:00.'),
      },
    ]);
  });

  it('splits on headings first, one chunk per short section, titled by its heading', () => {
    const text = [
      'Applies to every Arvel apartment.',
      '',
      '## Check-in policy §2.1',
      'Standard check-in is from 15:00.',
      '',
      '## Check-in policy §2.2',
      'Check-in between 08:00 and 12:00 carries a £25 fee.',
      '',
      '### Check-in policy §2.4',
      'Requests made less than 2 hours before arrival need duty manager review.',
    ].join('\n');
    const chunks = chunkText(text, { title: 'Check-in policy' });
    expect(chunks.map((c) => [c.ordinal, c.title, c.text])).toEqual([
      [0, 'Check-in policy', 'Applies to every Arvel apartment.'],
      [1, 'Check-in policy §2.1', 'Standard check-in is from 15:00.'],
      [2, 'Check-in policy §2.2', 'Check-in between 08:00 and 12:00 carries a £25 fee.'],
      [
        3,
        'Check-in policy §2.4',
        'Requests made less than 2 hours before arrival need duty manager review.',
      ],
    ]);
  });

  it('reads heading titles without their closing #s, also on very long lines', () => {
    const title = (line: string) => chunkText(`${line}\nText.`, { title: 'Doc' })[0]?.title;
    expect(title('## Parking ##')).toBe('Parking');
    expect(title('   # Parking   ###  ')).toBe('Parking');
    expect(title('# C# and F#')).toBe('C# and F');
    expect(title('# a ## b #')).toBe('a ## b');
    expect(title('# ##')).toBe('#');
    expect(title('#Parking')).toBe('Doc');
    expect(title('####### Parking')).toBe('Doc');

    const t0 = performance.now();
    expect(title(`# ${'#'.repeat(100_000)}x`)).toBe('#'.repeat(300));
    expect(title(`# a${' '.repeat(100_000)}b`)).toHaveLength(300);
    // A few milliseconds; the limit leaves room for a slow machine.
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it('joins a heading without text to the next section', () => {
    const text =
      '# Refund policy\n\n## Refund policy §1\nCancellations more than 14 days before arrival receive a full refund.';
    const chunks = chunkText(text, { title: 'Refunds' });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.title).toBe('Refund policy §1');
    expect(chunks[0]?.text).toBe(
      'Refund policy\n\nCancellations more than 14 days before arrival receive a full refund.',
    );
  });

  it('does not treat # lines inside code fences as headings', () => {
    const text = 'Intro.\n\n```\n# not a heading\n```\n\n## Real heading\nBody.';
    const chunks = chunkText(text, { title: 'Doc' });
    expect(chunks.map((c) => c.title)).toEqual(['Doc', 'Real heading']);
    expect(chunks[0]?.text).toContain('# not a heading');
  });

  it('packs a long section into chunks of at most the target, with the overlap carried over', () => {
    const paragraphs = Array.from({ length: 12 }, (_, i) => `Paragraph ${i}. ${words(60)}.`);
    const text = `## Long section\n${paragraphs.join('\n\n')}`;
    const chunks = chunkText(text, { title: 'Doc', targetTokens: 200, overlapTokens: 30 });
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) {
      expect(chunk.tokens).toBeLessThanOrEqual(200);
      expect(chunk.title).toBe('Long section');
    }
    // Every chunk after the first starts with the end of the one before.
    for (let i = 1; i < chunks.length; i++) {
      const previous = chunks[i - 1]?.text ?? '';
      const head = (chunks[i]?.text ?? '').slice(0, 40);
      expect(previous).toContain(head.split(' ').slice(1, 4).join(' '));
    }
    // Nothing is lost: every paragraph's label appears.
    const all = chunks.map((c) => c.text).join('\n');
    for (let i = 0; i < 12; i++) expect(all).toContain(`Paragraph ${i}.`);
    expect(chunks.map((c) => c.ordinal)).toEqual(chunks.map((_, i) => i));
  });

  it('uses the defaults of 500 tokens and 60 overlap', () => {
    const text = Array.from({ length: 40 }, (_, i) => `Sentence ${i} ${words(20)}.`).join(' ');
    const chunks = chunkText(text, { title: 'Doc' });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.tokens).toBeLessThanOrEqual(500);
    const first = chunks[0]?.text ?? '';
    const second = chunks[1]?.text ?? '';
    // About 60 tokens (240 characters) of overlap, starting at a word boundary.
    const shared = first.slice(-200).split(' ').slice(1).join(' ');
    expect(second.startsWith(second.slice(0, second.indexOf(shared)))).toBe(true);
    expect(second.indexOf(shared)).toBeGreaterThanOrEqual(0);
    expect(second.indexOf(shared)).toBeLessThan(45);
  });

  it('splits a paragraph without sentence breaks by words, and a giant word by characters', () => {
    const giant = 'x'.repeat(5000);
    const chunks = chunkText(`${words(400)} ${giant}`, {
      title: 'Doc',
      targetTokens: 100,
      overlapTokens: 10,
    });
    for (const chunk of chunks) expect(chunk.tokens).toBeLessThanOrEqual(100);
    expect(
      chunks
        .map((c) => c.text)
        .join('')
        .replace(/[^x]/g, '').length,
    ).toBeGreaterThanOrEqual(5000);
  });

  it('caps titles at 300 characters', () => {
    const chunks = chunkText(`# ${'T'.repeat(400)}\nBody`, { title: 'Doc' });
    expect(chunks[0]?.title).toHaveLength(300);
  });

  it('refuses an overlap that is not smaller than the target', () => {
    expect(() => chunkText('x', { title: 'Doc', targetTokens: 50, overlapTokens: 50 })).toThrow(
      RangeError,
    );
  });
});
