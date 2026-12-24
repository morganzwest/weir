import { createPiiMasker, DEFAULT_REPLY_STYLE } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { buildReplyPreviewPrompt, PREVIEW_RULES } from './voice-preview';

const noMask = createPiiMasker({ enabled: false, fields: [], data: {} });

describe('buildReplyPreviewPrompt (D-232)', () => {
  it('puts the agent prompt first, then the preview rules, then the style', () => {
    const { system, messages } = buildReplyPreviewPrompt({
      systemPrompt: '  You are the Arvel front desk.  ',
      style: { ...DEFAULT_REPLY_STYLE, tone: 'formal', examples: ['Good evening.'] },
      writtenAs: 'email',
      message: 'Can we check in late?',
      masker: noMask,
    });
    expect(system.startsWith('You are the Arvel front desk.')).toBe(true);
    expect(system).toContain(PREVIEW_RULES);
    expect(system).toContain('This conversation is by email.');
    expect(system).toContain('Tone: formal and courteous');
    // The style never comes before the rules it may not override.
    expect(system.indexOf('## Rules')).toBeLessThan(system.indexOf('## How to reply'));
    expect(system.indexOf('## How to reply')).toBeLessThan(system.indexOf('<example>'));
    expect(messages).toEqual([{ role: 'user', content: 'Can we check in late?' }]);
  });

  it('offers no tools and states that there are no facts to give', () => {
    const { system } = buildReplyPreviewPrompt({
      systemPrompt: '',
      style: DEFAULT_REPLY_STYLE,
      writtenAs: 'chat',
      message: 'Hi',
      masker: noMask,
    });
    expect(system).toContain('You have no knowledge, records or tools here.');
    expect(system).toContain('This conversation is a chat.');
  });

  it('masks personal details in the sample message and in the style', () => {
    const masker = createPiiMasker({ enabled: true, fields: ['email'], data: {} });
    const { system, messages } = buildReplyPreviewPrompt({
      systemPrompt: 'Front desk.',
      style: { ...DEFAULT_REPLY_STYLE, instructions: 'Copy bookings@arvel.example in.' },
      writtenAs: 'chat',
      message: 'Write to me at maya@guest.example please.',
      masker,
    });
    expect(system).not.toContain('bookings@arvel.example');
    expect(messages[0]?.content).not.toContain('maya@guest.example');
  });
});
