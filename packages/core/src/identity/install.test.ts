import { describe, expect, it } from 'vitest';
import { allowsManyOrganisations } from './install';

describe('WEIR_ORGANISATIONS (ADR 0004)', () => {
  it('allows one organisation unless told otherwise', () => {
    for (const value of [undefined, '', ' ', 'one']) {
      expect(allowsManyOrganisations({ WEIR_ORGANISATIONS: value })).toBe(false);
      expect(allowsManyOrganisations({ NODE_ENV: 'production', WEIR_ORGANISATIONS: value })).toBe(
        false,
      );
    }
  });

  it('allows many outside production', () => {
    expect(allowsManyOrganisations({ NODE_ENV: 'test', WEIR_ORGANISATIONS: 'many' })).toBe(true);
  });

  it('refuses many in production without the explicit opt-in', () => {
    const env = { NODE_ENV: 'production', WEIR_ORGANISATIONS: 'many' };
    expect(() => allowsManyOrganisations(env)).toThrow('not allowed in production');
    expect(() => allowsManyOrganisations({ ...env, WEIR_ALLOW_MANY_ORGANISATIONS: '1' })).toThrow(
      'not allowed in production',
    );
    expect(allowsManyOrganisations({ ...env, WEIR_ALLOW_MANY_ORGANISATIONS: 'true' })).toBe(true);
  });

  it('refuses the opt-in on its own and an unknown value', () => {
    expect(allowsManyOrganisations({ WEIR_ALLOW_MANY_ORGANISATIONS: 'true' })).toBe(false);
    expect(() => allowsManyOrganisations({ WEIR_ORGANISATIONS: 'several' })).toThrow('one or many');
  });
});
