import { describe, expect, it } from 'vitest';
import { tokenizeJson } from './json-tokens';

describe('tokenizeJson', () => {
  it('tags keys, strings, numbers and literals', () => {
    const tokens = tokenizeJson({ name: 'Ada', nights: 3, vip: true, note: null, rate: -1.5e2 });
    const kinds = tokens.filter((t) => t.kind !== 'plain').map((t) => [t.kind, t.text]);
    expect(kinds).toEqual([
      ['key', '"name"'],
      ['string', '"Ada"'],
      ['key', '"nights"'],
      ['number', '3'],
      ['key', '"vip"'],
      ['literal', 'true'],
      ['key', '"note"'],
      ['literal', 'null'],
      ['key', '"rate"'],
      ['number', '-150'],
    ]);
  });

  it('round-trips to the pretty-printed JSON', () => {
    const value = { a: [1, 'two', { b: false }], 'quote"key': 'say "hi" \\ there', empty: {} };
    const text = tokenizeJson(value)
      .map((t) => t.text)
      .join('');
    expect(text).toBe(JSON.stringify(value, null, 2));
  });

  it('does not treat digits or words inside strings as numbers or literals', () => {
    const tokens = tokenizeJson({ room: 'Room 12 true null' });
    expect(tokens.filter((t) => t.kind === 'number' || t.kind === 'literal')).toEqual([]);
    expect(tokens).toContainEqual({ kind: 'string', text: '"Room 12 true null"' });
  });

  it('keeps markup in strings as plain text', () => {
    const tokens = tokenizeJson('<img src=x onerror=alert(1)>');
    expect(tokens).toEqual([{ kind: 'string', text: '"<img src=x onerror=alert(1)>"' }]);
  });

  it('renders undefined as null', () => {
    expect(tokenizeJson(undefined)).toEqual([{ kind: 'literal', text: 'null' }]);
  });
});
