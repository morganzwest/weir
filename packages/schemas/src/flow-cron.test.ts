import { describe, expect, it } from 'vitest';
import { CRON_FIELD_COUNT_MESSAGE, parseCron } from './flow-cron';

describe('parseCron', () => {
  it.each([
    '0 7 * * *',
    '*/15 * * * *',
    '0 9-17 * * 1-5',
    '0,30 8,12,18 1 1-12/3 0',
    '59 23 31 12 7',
    '  0   7 * * *  ',
  ])('accepts %s', (src) => {
    expect(parseCron(src)).toEqual({ ok: true });
  });

  it.each([
    ['0 7 * *', CRON_FIELD_COUNT_MESSAGE],
    ['0 7 * * * *', CRON_FIELD_COUNT_MESSAGE],
    ['', CRON_FIELD_COUNT_MESSAGE],
    ['60 7 * * *', 'The minute must be 0 to 59.'],
    ['0 24 * * *', 'The hour must be 0 to 23.'],
    ['0 7 0 * *', 'The day of month must be 1 to 31.'],
    ['0 7 * 13 *', 'The month must be 1 to 12.'],
    ['0 7 * * 8', 'The day of week must be 0 to 7.'],
    ['0 17-9 * * *', 'The hour must be 0 to 23.'],
    ['*/0 * * * *', 'The minute step must be 1 to 59.'],
    ['0 7 * JAN *', 'The month field "JAN" can\'t be read.'],
    ['0 7 * * MON', 'The day of week field "MON" can\'t be read.'],
    ['0 7 ? * *', 'The day of month field "?" can\'t be read.'],
    ['0,,5 7 * * *', 'The minute field "0,,5" can\'t be read.'],
  ])('refuses %s', (src, detail) => {
    expect(parseCron(src)).toEqual({ ok: false, detail });
  });

  it('uses the prototype copy for the wrong number of fields', () => {
    expect(CRON_FIELD_COUNT_MESSAGE).toBe('The cron expression needs 5 fields.');
  });
});
