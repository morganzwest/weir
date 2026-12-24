import { describe, expect, it } from 'vitest';
import { safeNextPath } from './safe-next-path';

describe('safeNextPath', () => {
  it('keeps same-origin paths with query and hash', () => {
    expect(safeNextPath('/nqg/arvel/events?status=blocked#top')).toBe(
      '/nqg/arvel/events?status=blocked#top',
    );
  });

  it('keeps normalised same-origin paths that stay on this host', () => {
    expect(safeNextPath('/x/../nqg/arvel')).toBe('/nqg/arvel');
    expect(safeNextPath('/./nqg')).toBe('/nqg');
  });

  it.each([
    undefined,
    null,
    '',
    'https://evil.example/',
    '//evil.example/path',
    `/${String.fromCharCode(92)}evil.example`,
    'javascript:alert(1)',
    'events',
    // WHATWG normalisation turns each of these into the pathname //evil.example.
    '/.//evil.example',
    '/%2e//evil.example',
    '/%2E//evil.example/path?x=1',
    '/x/..//evil.example',
    '/x/%2e%2e//evil.example',
    '/./evil.example/..//evil.example',
  ])('falls back to / for %s', (value) => {
    expect(safeNextPath(value)).toBe('/');
  });
});
