// RFC 8785 JSON Canonicalization Scheme. Expected outputs are the RFC's own examples (§3.2.2,
// §3.2.3) and number vectors (Appendix B).

import { describe, expect, it } from 'vitest';
import { CanonicalizeError, canonicalize } from './jcs';

describe('canonicalize (RFC 8785)', () => {
  it('matches the RFC 8785 §3.2.2 example', () => {
    const input = JSON.parse(
      '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],' +
        '"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/",' +
        '"literals":[null,true,false]}',
    );
    expect(canonicalize(input)).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],' +
        '"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
  });

  it('sorts properties by UTF-16 code units (RFC 8785 §3.2.3)', () => {
    const input = {
      '€': 'Euro Sign',
      '\r': 'Carriage Return',
      דּ: 'Hebrew Letter Dalet With Dagesh',
      '1': 'One',
      '😀': 'Emoji: Grinning Face',
      '\u0080': 'Control',
      ö: 'Latin Small Letter O With Diaeresis',
    };
    expect(canonicalize(input)).toBe(
      '{"\\r":"Carriage Return","1":"One","\u0080":"Control",' +
        '"ö":"Latin Small Letter O With Diaeresis","€":"Euro Sign",' +
        '"😀":"Emoji: Grinning Face","דּ":"Hebrew Letter Dalet With Dagesh"}',
    );
  });

  it.each([
    [0, '0'],
    [-0, '0'],
    [5e-324, '5e-324'],
    [-5e-324, '-5e-324'],
    [1.7976931348623157e308, '1.7976931348623157e+308'],
    [-1.7976931348623157e308, '-1.7976931348623157e+308'],
    [9007199254740992, '9007199254740992'],
    [-9007199254740992, '-9007199254740992'],
    [295147905179352830000, '295147905179352830000'],
    [9.999999999999997e22, '9.999999999999997e+22'],
    [1e23, '1e+23'],
    [1.0000000000000001e23, '1.0000000000000001e+23'],
    [0.000001, '0.000001'],
    [9.999999999999997e-7, '9.999999999999997e-7'],
    [1e-7, '1e-7'],
    [1e21, '1e+21'],
    [999999999999999900000, '999999999999999900000'],
  ])('serialises the number %s as %s (RFC 8785 Appendix B)', (value, expected) => {
    expect(canonicalize(value)).toBe(expected);
  });

  it('nests arrays and objects without whitespace and keeps array order', () => {
    expect(canonicalize({ b: [3, { z: 1, a: [] }, 'x'], a: {} })).toBe(
      '{"a":{},"b":[3,{"a":[],"z":1},"x"]}',
    );
  });

  it('serialises literals and top-level primitives', () => {
    expect(canonicalize(null)).toBe('null');
    expect(canonicalize(true)).toBe('true');
    expect(canonicalize('a b')).toBe('"a b"');
  });

  it('omits object members whose value is undefined, as JSON.stringify does', () => {
    expect(canonicalize({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a bigint', 1n],
    ['a function', () => 1],
    ['a symbol', Symbol('x')],
    ['undefined', undefined],
    ['a Date', new Date(0)],
    ['a Map', new Map()],
    ['undefined inside an array', [1, undefined]],
    ['a lone high surrogate', 'a\ud800'],
    ['a lone low surrogate in a key', { '\udc00': 1 }],
  ])('rejects %s, which is not I-JSON', (_name, value) => {
    expect(() => canonicalize(value)).toThrow(CanonicalizeError);
  });

  it('rejects a sparse array like explicit undefined instead of emitting [1,,3]', () => {
    // biome-ignore lint/suspicious/noSparseArray: the hole is what this test is about
    const sparse = [1, , 3];
    expect(() => canonicalize(sparse)).toThrow(CanonicalizeError);
    expect(() => canonicalize({ list: sparse })).toThrow('$.list[1]');
    expect(() => canonicalize(new Array(2))).toThrow('$[0]');
  });

  it('rejects cyclic structures', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(() => canonicalize(cyclic)).toThrow(CanonicalizeError);
  });

  it('accepts the same object twice when it is not an ancestor of itself', () => {
    const shared = { x: 1 };
    expect(canonicalize({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
  });

  it('accepts objects with a null prototype', () => {
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { b: 2, a: 1 });
    expect(canonicalize(bare)).toBe('{"a":1,"b":2}');
  });

  it('names the path of the offending value without echoing it', () => {
    expect(() => canonicalize({ guest: { visits: [1, Number.NaN] } })).toThrow('$.guest.visits[1]');
  });
});
