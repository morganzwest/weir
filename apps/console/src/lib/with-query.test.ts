import { describe, expect, it } from 'vitest';
import { withQuery } from './with-query';

describe('withQuery (D-338 redirects)', () => {
  it('carries the old query string to the new page', () => {
    expect(
      withQuery('/a/ws/settings/integrations', { hubspot: 'connected', connection: 'hsc_1' }),
    ).toBe('/a/ws/settings/integrations?hubspot=connected&connection=hsc_1');
  });

  it('keeps the target’s own query and lets it win', () => {
    expect(withQuery('/a/ws/developers/api?view=sdk', { view: 'http', x: '1' })).toBe(
      '/a/ws/developers/api?view=sdk&x=1',
    );
  });

  it('repeats array values and skips undefined ones', () => {
    expect(withQuery('/p', { a: ['1', '2'], b: undefined })).toBe('/p?a=1&a=2');
    expect(withQuery('/p', {})).toBe('/p');
  });
});
