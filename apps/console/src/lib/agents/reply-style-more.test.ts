import { DEFAULT_REPLY_STYLE } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { moreSettingsChanged } from './reply-style-more';

describe('moreSettingsChanged', () => {
  it('is false for the defaults and for the settings that always show', () => {
    expect(moreSettingsChanged({ ...DEFAULT_REPLY_STYLE })).toBe(false);
    expect(moreSettingsChanged({ ...DEFAULT_REPLY_STYLE, tone: 'formal', length: 'short' })).toBe(
      false,
    );
  });
  it('ignores blank text and empty lines', () => {
    expect(
      moreSettingsChanged({ ...DEFAULT_REPLY_STYLE, signOff: '  ', examples: ['', ' '] }),
    ).toBe(false);
  });
  it('is true when a hidden setting has a value', () => {
    expect(moreSettingsChanged({ ...DEFAULT_REPLY_STYLE, emoji: 'sparingly' })).toBe(true);
    expect(moreSettingsChanged({ ...DEFAULT_REPLY_STYLE, wordsToAvoid: ['cheap'] })).toBe(true);
    expect(moreSettingsChanged({ ...DEFAULT_REPLY_STYLE, instructions: 'Use first names.' })).toBe(
      true,
    );
  });
});
