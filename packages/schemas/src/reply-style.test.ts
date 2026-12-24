import { describe, expect, it } from 'vitest';
import {
  applyReplyStyle,
  applyVoice,
  DEFAULT_REPLY_STYLE,
  messagingChannelOf,
  REPLY_STYLE_COPY,
  REPLY_STYLE_KEYS,
  type ReplyStyle,
  readReplyStyle,
  readVoiceOverrides,
  replyStyleOverrideSchema,
  replyStyleSchema,
  replyStyleSummary,
  replyWrittenAs,
  resolveReplyStyle,
  voiceOverridesFrom,
  voiceOverridesSchema,
} from './reply-style';
import { guestMessageData, playgroundMessageSchema } from './webchat';

describe('reply style (D-222)', () => {
  it('fills defaults, trims text and refuses long text', () => {
    expect(replyStyleSchema.parse({})).toEqual(DEFAULT_REPLY_STYLE);
    expect(replyStyleSchema.parse({ tone: 'warm', signOff: ' The team ' })).toMatchObject({
      tone: 'warm',
      signOff: 'The team',
    });
    const long = replyStyleSchema.safeParse({ instructions: 'x'.repeat(2001) });
    expect(long.success ? null : long.error.issues[0]?.message).toBe(
      REPLY_STYLE_COPY.instructionsLong,
    );
    expect(replyStyleOverrideSchema.safeParse({ tone: 'shouty' }).success).toBe(false);
  });

  it('reads anything stored that is not a style as the default', () => {
    expect(readReplyStyle(null)).toEqual(DEFAULT_REPLY_STYLE);
    expect(readReplyStyle({ tone: 'nope' })).toEqual(DEFAULT_REPLY_STYLE);
    expect(readReplyStyle({ length: 'short' }).length).toBe('short');
  });

  it('applies a step’s changes and adds its guidance after the agent’s', () => {
    const agent = { ...DEFAULT_REPLY_STYLE, signOff: 'Arvel', instructions: 'Be brief.' };
    expect(applyReplyStyle(agent)).toBe(agent);
    expect(
      applyReplyStyle(agent, { format: 'email', signOff: ' ', instructions: 'Say sorry.' }),
    ).toEqual({ ...agent, format: 'email', instructions: 'Be brief.\nSay sorry.' });
  });

  it('adds a step’s words to the agent’s and replaces its examples only when it has some', () => {
    const agent: ReplyStyle = {
      ...DEFAULT_REPLY_STYLE,
      wordsToUse: ['home from home'],
      wordsToAvoid: ['unfortunately'],
      examples: ['Hi Sam, of course!'],
    };
    const step = applyReplyStyle(agent, {
      language: 'fr',
      spelling: 'american',
      emoji: 'sparingly',
      wordsToUse: ['Home From Home', 'welcome'],
      wordsToAvoid: ['policy'],
      examples: [],
    });
    expect(step).toMatchObject({
      language: 'fr',
      spelling: 'american',
      emoji: 'sparingly',
      wordsToUse: ['home from home', 'welcome'],
      wordsToAvoid: ['unfortunately', 'policy'],
      examples: ['Hi Sam, of course!'],
    });
    expect(applyReplyStyle(agent, { examples: ['Bonjour !'] }).examples).toEqual(['Bonjour !']);
  });
});

describe('more voice settings (D-231)', () => {
  it('defaults to the guest’s language, British spelling and no emoji', () => {
    expect(DEFAULT_REPLY_STYLE).toMatchObject({
      language: 'guest',
      spelling: 'british',
      emoji: 'never',
      wordsToUse: [],
      wordsToAvoid: [],
      examples: [],
    });
    // A style saved before D-231 reads with the new defaults.
    expect(readReplyStyle({ tone: 'warm', length: 'short' })).toEqual({
      ...DEFAULT_REPLY_STYLE,
      tone: 'warm',
      length: 'short',
    });
    expect(replyStyleSchema.safeParse({ language: 'klingon' }).success).toBe(false);
    expect(replyStyleSchema.safeParse({ emoji: 'lots' }).success).toBe(false);
  });

  it('tidies the word lists and caps them', () => {
    expect(
      replyStyleSchema.parse({ wordsToUse: [' welcome ', '', 'Welcome', 'home from home'] })
        .wordsToUse,
    ).toEqual(['welcome', 'home from home']);
    const many = replyStyleSchema.safeParse({
      wordsToAvoid: Array.from({ length: 21 }, (_, i) => `word ${i}`),
    });
    expect(many.success ? null : many.error.issues[0]?.message).toBe(REPLY_STYLE_COPY.wordsMany);
    const long = replyStyleSchema.safeParse({ wordsToUse: ['x'.repeat(61)] });
    expect(long.success ? null : long.error.issues[0]?.message).toBe(REPLY_STYLE_COPY.wordLong);
    const lines = replyStyleSchema.safeParse({ wordsToUse: ['two\nlines'] });
    expect(lines.success ? null : lines.error.issues[0]?.message).toBe(REPLY_STYLE_COPY.wordLines);
  });

  it('keeps at most five examples of at most 500 characters', () => {
    expect(replyStyleSchema.parse({ examples: [' Hi! ', ' '] }).examples).toEqual(['Hi!']);
    const many = replyStyleSchema.safeParse({
      examples: Array.from({ length: 6 }, (_, i) => `Example ${i}`),
    });
    expect(many.success ? null : many.error.issues[0]?.message).toBe(REPLY_STYLE_COPY.examplesMany);
    const long = replyStyleSchema.safeParse({ examples: ['x'.repeat(501)] });
    expect(long.success ? null : long.error.issues[0]?.message).toBe(REPLY_STYLE_COPY.exampleLong);
  });

  it('names the tone, length and language in one line', () => {
    expect(replyStyleSummary({ ...DEFAULT_REPLY_STYLE, language: 'da' })).toBe(
      'Friendly · Medium · Danish',
    );
  });
});

describe('shared voices (D-230)', () => {
  const voice: ReplyStyle = {
    ...DEFAULT_REPLY_STYLE,
    tone: 'warm',
    signOff: 'The Arvel team',
    wordsToUse: ['welcome'],
  };

  it('applies the agent’s own settings over its voice', () => {
    expect(applyVoice(voice, {})).toEqual(voice);
    expect(applyVoice(voice, { tone: 'formal', wordsToUse: [] })).toEqual({
      ...voice,
      tone: 'formal',
      wordsToUse: [],
    });
  });

  it('finds the settings that differ from the voice', () => {
    expect(voiceOverridesFrom(voice, voice)).toEqual({});
    expect(voiceOverridesFrom(voice, { ...voice, length: 'short', examples: ['Hi'] })).toEqual({
      length: 'short',
      examples: ['Hi'],
    });
    for (const key of REPLY_STYLE_KEYS) expect(key in DEFAULT_REPLY_STYLE).toBe(true);
  });

  it('resolves a custom agent from its own style and an agent on a voice from both', () => {
    expect(resolveReplyStyle(null, { tone: 'casual' })).toEqual({
      ...DEFAULT_REPLY_STYLE,
      tone: 'casual',
    });
    expect(resolveReplyStyle(voice, { length: 'detailed' })).toEqual({
      ...voice,
      length: 'detailed',
    });
    // Unreadable stored values never fail a turn.
    expect(resolveReplyStyle({ tone: 'shouty' }, { length: 'huge' })).toEqual(DEFAULT_REPLY_STYLE);
    expect(readVoiceOverrides({ tone: 'warm' })).toEqual({ tone: 'warm' });
    expect(readVoiceOverrides('nope')).toEqual({});
    expect(voiceOverridesSchema.safeParse({ colour: 'blue' }).success).toBe(false);
  });

  it('writes as email for an email channel or when told to', () => {
    expect(replyWrittenAs(DEFAULT_REPLY_STYLE, { channel: 'HubSpot email' })).toBe('email');
    expect(replyWrittenAs(DEFAULT_REPLY_STYLE, { channel: 'Web chat' })).toBe('chat');
    expect(replyWrittenAs(DEFAULT_REPLY_STYLE, {})).toBe('chat');
    expect(replyWrittenAs({ format: 'chat' }, { channel: 'Email' })).toBe('chat');
    expect(replyWrittenAs({ format: 'email' }, { channel: 'Web chat' })).toBe('email');
  });

  it('always writes SMS and WhatsApp conversations as chat (D-240)', () => {
    expect(replyWrittenAs({ format: 'email' }, { channel: 'SMS' })).toBe('chat');
    expect(replyWrittenAs({ format: 'email' }, { channel: 'HubSpot WhatsApp' })).toBe('chat');
    expect(messagingChannelOf({ channel: 'HubSpot SMS' })).toBe('sms');
    expect(messagingChannelOf({ channel: 'WhatsApp' })).toBe('whatsapp');
    expect(messagingChannelOf({ channel: 'HubSpot email' })).toBeNull();
    expect(messagingChannelOf({ channel: 'Smsville chat' })).toBeNull();
    expect(messagingChannelOf({})).toBeNull();
  });
});

describe('Playground channels (D-222)', () => {
  it('accepts a channel and a subject, and writes them into the event', () => {
    const input = playgroundMessageSchema.parse({
      clientMessageId: '6f1c2a4e-8d3b-4b7a-9c1d-2e3f4a5b6c7d',
      message: 'Hello',
      guest: { name: 'Sam' },
      channel: 'email',
      subject: ' Arrival ',
    });
    expect(input).toMatchObject({ channel: 'email', subject: 'Arrival' });
    expect(
      guestMessageData('conv-12345678', { name: 'Sam' }, 'Hello', {
        channel: 'Email',
        subject: 'Arrival',
      }),
    ).toEqual({
      conversationId: 'conv-12345678',
      channel: 'Email',
      subject: 'Arrival',
      guestName: 'Sam',
      message: 'Hello',
    });
    expect(guestMessageData('conv-12345678', { name: 'Sam' }, 'Hi').channel).toBe('Web chat');
  });
});
