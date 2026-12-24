import { describe, expect, it } from 'vitest';
import {
  applyReplyStyle,
  DEFAULT_REPLY_STYLE,
  formatReplyDate,
  REPLY_DATE_FORMAT_LABELS,
  REPLY_DATE_FORMATS,
  readReplyStyle,
  replyStyleSchema,
} from './reply-style';
import { replyStyleLines } from './reply-style-prompt';

describe('date formats (D-327)', () => {
  it('writes one date in every format', () => {
    const sunday = '2026-12-13';
    expect(
      Object.fromEntries(REPLY_DATE_FORMATS.map((f) => [f, formatReplyDate(sunday, f)])),
    ).toEqual({
      'weekday-long': 'Sunday 13 December 2026',
      'weekday-ordinal': 'Sunday 13th December 2026',
      'weekday-ordinal-of': 'Sunday 13th of December 2026',
      'weekday-comma': 'Sunday, 13 December 2026',
      'weekday-no-year': 'Sunday 13 December',
      'weekday-short': 'Sun 13 Dec 2026',
      long: '13 December 2026',
      ordinal: '13th December 2026',
      short: '13 Dec 2026',
      'us-weekday': 'Sunday, December 13, 2026',
      'us-long': 'December 13, 2026',
      'weekday-dmy': 'Sunday 13/12/2026',
      dmy: '13/12/2026',
      mdy: '12/13/2026',
      'dmy-dots': '13.12.2026',
      iso: '2026-12-13',
    });
  });

  it('gets weekdays and ordinals right across months, years and leap days', () => {
    expect(formatReplyDate('2026-12-12', 'weekday-ordinal')).toBe('Saturday 12th December 2026');
    expect(formatReplyDate('2027-01-01', 'weekday-ordinal-of')).toBe('Friday 1st of January 2027');
    expect(formatReplyDate('2028-02-29', 'weekday-long')).toBe('Tuesday 29 February 2028');
    for (const [day, suffix] of [
      ['02', 'nd'],
      ['03', 'rd'],
      ['11', 'th'],
      ['12', 'th'],
      ['13', 'th'],
      ['21', 'st'],
      ['22', 'nd'],
      ['23', 'rd'],
      ['31', 'st'],
    ] as const) {
      expect(formatReplyDate(`2026-12-${day}`, 'ordinal')).toBe(
        `${Number(day)}${suffix} December 2026`,
      );
    }
  });

  it('labels each format with its example', () => {
    expect(REPLY_DATE_FORMAT_LABELS['weekday-long']).toBe('Sunday 13 December 2026');
    expect(REPLY_DATE_FORMAT_LABELS.iso).toBe('2026-12-13');
  });

  it('defaults to the weekday and the full date, and reads older styles with it', () => {
    expect(DEFAULT_REPLY_STYLE.dateFormat).toBe('weekday-long');
    expect(readReplyStyle({ tone: 'warm' }).dateFormat).toBe('weekday-long');
    expect(replyStyleSchema.safeParse({ dateFormat: 'yyyy' }).success).toBe(false);
    expect(applyReplyStyle(DEFAULT_REPLY_STYLE, { dateFormat: 'dmy' }).dateFormat).toBe('dmy');
    expect(applyReplyStyle(DEFAULT_REPLY_STYLE, {}).dateFormat).toBe('weekday-long');
  });

  it('tells the model how to write dates, with an example and the weekday when the guest names one', () => {
    const lines = replyStyleLines(
      { ...DEFAULT_REPLY_STYLE, dateFormat: 'weekday-ordinal-of' },
      'chat',
    );
    expect(lines).toContain(
      'Write every date for the guest like this: Sunday 13th of December 2026 (that is 2026-12-13), whatever format the records, tools or the guest use. Write month and day names in the language of the reply. When the guest names a day of the week, such as Sunday, give that day with the date. Take weekdays from the calendar under Today; never work them out yourself.',
    );
    const iso = replyStyleLines({ ...DEFAULT_REPLY_STYLE, dateFormat: 'iso' }, 'chat');
    expect(iso.find((l) => l.startsWith('Write every date'))).toMatch(
      /^Write every date for the guest like this: 2026-12-13, whatever/,
    );
  });
});
