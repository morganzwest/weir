import { describe, expect, it } from 'vitest';
import { highlight } from './highlight';

const kinds = (code: string, lang: string) =>
  highlight(code, lang)
    .filter((t) => t.kind)
    .map((t) => `${t.kind}:${t.text}`);

describe('highlight', () => {
  it('keeps every character', () => {
    const code = 'const a = "b"; // c\nawait x(`y`);';
    expect(
      highlight(code, 'ts')
        .map((t) => t.text)
        .join(''),
    ).toBe(code);
  });

  it('marks TypeScript keywords, strings and comments', () => {
    expect(kinds('import { x } from "y"; // z', 'ts')).toEqual([
      'k:import',
      'k:from',
      's:"y"',
      'c:// z',
    ]);
  });

  it('marks JSON keys apart from string values', () => {
    expect(kinds('{ "id": "evt_1", "ok": true }', 'json')).toEqual([
      'p:"id"',
      's:"evt_1"',
      'p:"ok"',
      'k:true',
    ]);
  });

  it('marks shell commands only at the start of a line', () => {
    expect(kinds('curl https://x \\\n  -H "A: b" # c', 'bash')).toEqual([
      'k:curl',
      's:"A: b"',
      'c:# c',
    ]);
  });

  it('leaves unknown languages plain', () => {
    expect(highlight('a "b"', 'text')).toEqual([{ text: 'a "b"' }]);
  });
});
