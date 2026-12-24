import { describe, expect, it } from 'vitest';
import { isValidTimeZone, updateOrgGeneralSchema } from './settings';

describe('isValidTimeZone', () => {
  it('accepts IANA names and UTC', () => {
    expect(isValidTimeZone('Europe/London')).toBe(true);
    expect(isValidTimeZone('America/Argentina/Buenos_Aires')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
  });

  it('refuses offsets and abbreviations that Postgres reads differently', () => {
    for (const zone of ['+05:00', '-0300', 'EST', 'GMT', 'Mars/Base', '']) {
      expect(isValidTimeZone(zone)).toBe(false);
    }
    expect(
      updateOrgGeneralSchema.safeParse({
        name: 'Acme',
        timeZone: '+05:00',
        expectedUpdatedAt: '2026-12-06T10:00:00.000Z',
      }).success,
    ).toBe(false);
  });
});
