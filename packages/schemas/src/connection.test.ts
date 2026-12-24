import { describe, expect, it } from 'vitest';
import {
  connectionSecretSchema,
  createConnectionSchema,
  hasEncodedPathSeparator,
  isUrlInsideBase,
  parseConnectionBaseUrl,
} from './connection';

describe('connection base URL (D-17)', () => {
  it('normalises https URLs with a dotted host', () => {
    expect(parseConnectionBaseUrl('https://API.Example.com/v1/')).toEqual({
      ok: true,
      baseUrl: 'https://api.example.com/v1',
    });
    expect(parseConnectionBaseUrl('https://api.example.com')).toEqual({
      ok: true,
      baseUrl: 'https://api.example.com',
    });
    expect(parseConnectionBaseUrl('https://api.example.com:8443/')).toEqual({
      ok: true,
      baseUrl: 'https://api.example.com:8443',
    });
  });

  it.each([
    'http://api.example.com',
    'https://localhost',
    'https://user:pass@api.example.com',
    'https://api.example.com/?a=1',
    'https://api.example.com/#x',
    'ftp://api.example.com',
    'api.example.com',
  ])('refuses %s', (value) => {
    expect(parseConnectionBaseUrl(value).ok).toBe(false);
  });

  it('keeps requests inside the base URL', () => {
    const base = 'https://api.example.com/v1';
    expect(isUrlInsideBase(new URL('https://api.example.com/v1'), base)).toBe(true);
    expect(isUrlInsideBase(new URL('https://api.example.com/v1/refunds?x=1'), base)).toBe(true);
    expect(isUrlInsideBase(new URL('https://api.example.com/v10/refunds'), base)).toBe(false);
    expect(isUrlInsideBase(new URL('https://api.example.com/v2'), base)).toBe(false);
    expect(isUrlInsideBase(new URL('https://evil.example.com/v1'), base)).toBe(false);
    expect(isUrlInsideBase(new URL('https://api.example.com:444/v1'), base)).toBe(false);
    expect(isUrlInsideBase(new URL('https://api.example.com/x'), 'https://api.example.com')).toBe(
      true,
    );
  });
});

describe('encoded path separators (D-113)', () => {
  const base = 'https://api.example.com/v1';
  it.each([
    'https://api.example.com/v1/..%2Fadmin',
    'https://api.example.com/v1/a%2fb',
    'https://api.example.com/v1/..%5Cadmin',
    'https://api.example.com/v1/a%5cb',
    'https://api.example.com/v1/x/%2F',
  ])('finds one after the base in %s', (url) => {
    expect(hasEncodedPathSeparator(new URL(url), base)).toBe(true);
  });

  it.each([
    'https://api.example.com/v1/refunds/re_1',
    'https://api.example.com/v1/a%252Fb',
    'https://api.example.com/v1/a?next=%2Fadmin',
    'https://api.example.com/v1/a#%2F',
    'https://api.example.com/v1/caf%C3%A9',
  ])('finds none in %s', (url) => {
    expect(hasEncodedPathSeparator(new URL(url), base)).toBe(false);
  });

  it('checks the whole path when the base has none', () => {
    expect(
      hasEncodedPathSeparator(new URL('https://api.example.com/a%2Fb'), 'https://api.example.com'),
    ).toBe(true);
  });
});

describe('connection secrets', () => {
  it('accepts credential headers and refuses reserved or injected ones', () => {
    expect(
      connectionSecretSchema.safeParse({ headers: { Authorization: 'Bearer abc' } }).success,
    ).toBe(true);
    for (const headers of [
      { Host: 'x' },
      { 'Idempotency-Key': 'x' },
      { 'X-Api-Key': 'a\r\nX-Evil: 1' },
      { 'Bad Name': 'x' },
      { 'X-Key': '' },
      { 'x-key': 'a', 'X-Key': 'b' },
      Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`X-H${i}`, 'v'])),
    ]) {
      expect(connectionSecretSchema.safeParse({ headers }).success).toBe(false);
    }
  });

  it('parses the create form with defaults', () => {
    expect(
      createConnectionSchema.parse({ name: '  Payments ', baseUrl: 'https://pay.example.com/' }),
    ).toEqual({ name: 'Payments', kind: 'http', baseUrl: 'https://pay.example.com', headers: {} });
    expect(createConnectionSchema.safeParse({ name: 'ab', baseUrl: 'https://a.b' }).success).toBe(
      false,
    );
  });
});
