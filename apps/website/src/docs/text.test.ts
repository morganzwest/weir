import { describe, expect, it } from 'vitest';
import { headingsOf, longDate, plainHeading, readingMinutes, slugify } from './text';

describe('slugify', () => {
  it('lower-cases and joins words with hyphens', () => {
    expect(slugify('Retry and timeouts')).toBe('retry-and-timeouts');
    expect(slugify('The `Weir-Signature` header')).toBe('the-weir-signature-header');
    expect(slugify('  Errors (RFC 9457)  ')).toBe('errors-rfc-9457');
  });

  it('drops apostrophes, straight or curly', () => {
    expect(slugify("What's next")).toBe('whats-next');
    expect(slugify('Don\u2019t repeat')).toBe('dont-repeat');
  });
});

describe('headingsOf', () => {
  it('lists h2, h3 and <Step> titles, skipping fenced code', () => {
    const source = [
      'export const meta = {};',
      '## Install the [SDK](/docs/typescript-sdk)',
      '### Options',
      '```bash',
      '## not a heading',
      '```',
      '<Step title="Add your API key">',
      `<Step title="Copy Weir's details">`,
      '#### too deep',
    ].join('\n');
    expect(headingsOf(source)).toEqual([
      { id: 'install-the-sdk', text: 'Install the SDK', depth: 2 },
      { id: 'options', text: 'Options', depth: 3 },
      { id: 'add-your-api-key', text: 'Add your API key', depth: 2 },
      { id: 'copy-weirs-details', text: "Copy Weir's details", depth: 2 },
    ]);
  });
});

describe('plainHeading', () => {
  it('drops links, ticks and emphasis', () => {
    expect(plainHeading('Call **`callContract`** from [the SDK](/x)')).toBe(
      'Call callContract from the SDK',
    );
  });
});

describe('readingMinutes and longDate', () => {
  it('reads 200 words a minute, at least one', () => {
    expect(readingMinutes('word '.repeat(10))).toBe(1);
    expect(readingMinutes('word '.repeat(1000))).toBe(5);
  });

  it('writes ISO dates the British way', () => {
    expect(longDate('2026-12-08')).toBe('8 December 2026');
    expect(longDate('soon')).toBe('soon');
  });
});
