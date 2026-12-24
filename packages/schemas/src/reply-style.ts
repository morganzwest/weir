// Agent reply style (D-222, D-230, D-231): the tone, the length, whether replies are written as a
// chat or an email (by default, as the conversation's channel), an email sign-off, the team's own
// guidance on how to respond, the reply language, spelling, emoji, words and phrases to use and to
// avoid, and example replies. Held by a shared voice (D-230) or set on the agent (Configuration
// tab); an agent on a voice may change single settings, and a flow's agent step can change any of
// it for that step. The engine turns the style into prompt rules for agent turns and agent steps
// (`replyStyleLines`).

import { z } from 'zod';

export const REPLY_TONES = ['friendly', 'warm', 'professional', 'formal', 'casual'] as const;
export type ReplyTone = (typeof REPLY_TONES)[number];

export const REPLY_LENGTHS = ['short', 'medium', 'detailed'] as const;
export type ReplyLength = (typeof REPLY_LENGTHS)[number];

/** `channel` writes as the conversation's channel: an email as an email, anything else as chat. */
export const REPLY_FORMATS = ['channel', 'chat', 'email'] as const;
export type ReplyFormat = (typeof REPLY_FORMATS)[number];

/**
 * D-231: `guest` answers in the language the guest writes in; anything else is a fixed language
 * (ISO 639-1), whatever the guest writes in. "Match the guest" first, then by English name.
 */
export const REPLY_LANGUAGES = [
  'guest',
  'ar',
  'zh',
  'cs',
  'da',
  'nl',
  'en',
  'fi',
  'fr',
  'de',
  'el',
  'he',
  'hi',
  'it',
  'ja',
  'ko',
  'nb',
  'pl',
  'pt',
  'ru',
  'es',
  'sv',
  'tr',
  'uk',
  'cy',
] as const;
export type ReplyLanguage = (typeof REPLY_LANGUAGES)[number];

/** D-231: how English is spelt. Other languages are written as they are. */
export const REPLY_SPELLINGS = ['british', 'american'] as const;
export type ReplySpelling = (typeof REPLY_SPELLINGS)[number];

/**
 * D-327: how dates are written to the guest. Tools and records use YYYY-MM-DD; the reply uses the
 * agent's format. Labels are each format's example (`formatReplyDate`).
 */
export const REPLY_DATE_FORMATS = [
  'weekday-long',
  'weekday-ordinal',
  'weekday-ordinal-of',
  'weekday-comma',
  'weekday-no-year',
  'weekday-short',
  'long',
  'ordinal',
  'short',
  'us-weekday',
  'us-long',
  'weekday-dmy',
  'dmy',
  'mdy',
  'dmy-dots',
  'iso',
] as const;
export type ReplyDateFormat = (typeof REPLY_DATE_FORMATS)[number];

/** The date every format's label and prompt example is shown with: a Sunday. */
export const REPLY_DATE_EXAMPLE = '2026-12-13';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const ordinal = (day: number) => {
  const tens = day % 100;
  if (tens >= 11 && tens <= 13) return `${day}th`;
  return `${day}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[day % 10] ?? 'th'}`;
};

/** `iso` (YYYY-MM-DD) written in `format`, in English. Pure; the calendar date, no time zone. */
export function formatReplyDate(iso: string, format: ReplyDateFormat): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] as string;
  const month = MONTHS[m - 1] as string;
  const dd = String(d).padStart(2, '0');
  const mm = String(m).padStart(2, '0');
  switch (format) {
    case 'weekday-long':
      return `${weekday} ${d} ${month} ${y}`;
    case 'weekday-ordinal':
      return `${weekday} ${ordinal(d)} ${month} ${y}`;
    case 'weekday-ordinal-of':
      return `${weekday} ${ordinal(d)} of ${month} ${y}`;
    case 'weekday-comma':
      return `${weekday}, ${d} ${month} ${y}`;
    case 'weekday-no-year':
      return `${weekday} ${d} ${month}`;
    case 'weekday-short':
      return `${weekday.slice(0, 3)} ${d} ${month.slice(0, 3)} ${y}`;
    case 'long':
      return `${d} ${month} ${y}`;
    case 'ordinal':
      return `${ordinal(d)} ${month} ${y}`;
    case 'short':
      return `${d} ${month.slice(0, 3)} ${y}`;
    case 'us-weekday':
      return `${weekday}, ${month} ${d}, ${y}`;
    case 'us-long':
      return `${month} ${d}, ${y}`;
    case 'weekday-dmy':
      return `${weekday} ${dd}/${mm}/${y}`;
    case 'dmy':
      return `${dd}/${mm}/${y}`;
    case 'mdy':
      return `${mm}/${dd}/${y}`;
    case 'dmy-dots':
      return `${dd}.${mm}.${y}`;
    case 'iso':
      return `${y}-${mm}-${dd}`;
  }
}

export const REPLY_DATE_FORMAT_LABELS: Readonly<Record<ReplyDateFormat, string>> =
  Object.fromEntries(
    REPLY_DATE_FORMATS.map((format) => [format, formatReplyDate(REPLY_DATE_EXAMPLE, format)]),
  ) as Record<ReplyDateFormat, string>;

/** D-231: emoji are never used, or now and then. */
export const REPLY_EMOJI = ['never', 'sparingly'] as const;
export type ReplyEmoji = (typeof REPLY_EMOJI)[number];

export const REPLY_TONE_LABELS: Readonly<Record<ReplyTone, string>> = {
  friendly: 'Friendly',
  warm: 'Warm',
  professional: 'Professional',
  formal: 'Formal',
  casual: 'Casual',
};

export const REPLY_LENGTH_LABELS: Readonly<Record<ReplyLength, string>> = {
  short: 'Short',
  medium: 'Medium',
  detailed: 'Detailed',
};

export const REPLY_FORMAT_LABELS: Readonly<Record<ReplyFormat, string>> = {
  channel: 'Match the channel',
  chat: 'Always as chat',
  email: 'Always as email',
};

/** Names of the reply languages, in English (as the prompt names them). */
export const REPLY_LANGUAGE_LABELS: Readonly<Record<ReplyLanguage, string>> = {
  guest: 'Match the guest',
  ar: 'Arabic',
  zh: 'Chinese (Simplified)',
  cs: 'Czech',
  da: 'Danish',
  nl: 'Dutch',
  en: 'English',
  fi: 'Finnish',
  fr: 'French',
  de: 'German',
  el: 'Greek',
  he: 'Hebrew',
  hi: 'Hindi',
  it: 'Italian',
  ja: 'Japanese',
  ko: 'Korean',
  nb: 'Norwegian',
  pl: 'Polish',
  pt: 'Portuguese',
  ru: 'Russian',
  es: 'Spanish',
  sv: 'Swedish',
  tr: 'Turkish',
  uk: 'Ukrainian',
  cy: 'Welsh',
};

export const REPLY_SPELLING_LABELS: Readonly<Record<ReplySpelling, string>> = {
  british: 'British',
  american: 'American',
};

export const REPLY_EMOJI_LABELS: Readonly<Record<ReplyEmoji, string>> = {
  never: 'Never',
  sparingly: 'Sparingly',
};

/** Most words a reply may have, by length and by how it is written. */
export const REPLY_WORDS: Readonly<Record<ReplyLength, { chat: number; email: number }>> = {
  short: { chat: 50, email: 100 },
  medium: { chat: 120, email: 200 },
  detailed: { chat: 200, email: 350 },
};

export const REPLY_STYLE_LIMITS = {
  signOffMax: 100,
  instructionsMax: 2000,
  /** D-231: words and phrases per list, and characters per word or phrase. */
  wordsMax: 20,
  wordMax: 60,
  /** D-231: example replies, and characters per example. */
  examplesMax: 5,
  exampleMax: 500,
} as const;

export const REPLY_STYLE_COPY = {
  signOffLong: `Sign-offs can be at most ${REPLY_STYLE_LIMITS.signOffMax} characters.`,
  instructionsLong: `How to respond can be at most ${REPLY_STYLE_LIMITS.instructionsMax.toLocaleString('en-GB')} characters.`,
  wordLong: `Words and phrases can be at most ${REPLY_STYLE_LIMITS.wordMax} characters.`,
  wordLines: 'Put each word or phrase on its own line.',
  wordsMany: `Add at most ${REPLY_STYLE_LIMITS.wordsMax} words and phrases to each list.`,
  exampleLong: `Example replies can be at most ${REPLY_STYLE_LIMITS.exampleMax} characters.`,
  examplesMany: `Add at most ${REPLY_STYLE_LIMITS.examplesMax} example replies.`,
} as const;

export interface ReplyStyle {
  tone: ReplyTone;
  length: ReplyLength;
  format: ReplyFormat;
  /** Who an email is signed by, such as "The Arvel team". Empty: "the team". */
  signOff: string;
  /** The team's own guidance, such as "Always offer to book a taxi". */
  instructions: string;
  /** D-231: `guest` or a fixed language. */
  language: ReplyLanguage;
  /** D-231: how English is spelt. */
  spelling: ReplySpelling;
  /** D-231: whether emoji may be used. */
  emoji: ReplyEmoji;
  /** D-327: how dates are written to the guest. */
  dateFormat: ReplyDateFormat;
  /** D-231: words and phrases to use where they fit. */
  wordsToUse: string[];
  /** D-231: words and phrases never to use. */
  wordsToAvoid: string[];
  /** D-231: example replies, given to the model as style examples only. */
  examples: string[];
}

export const DEFAULT_REPLY_STYLE: ReplyStyle = {
  tone: 'friendly',
  length: 'medium',
  format: 'channel',
  signOff: '',
  instructions: '',
  language: 'guest',
  spelling: 'british',
  emoji: 'never',
  dateFormat: 'weekday-long',
  wordsToUse: [],
  wordsToAvoid: [],
  examples: [],
};

/** Every setting of a style, in the order the forms show them. */
export const REPLY_STYLE_KEYS = [
  'tone',
  'length',
  'format',
  'language',
  'spelling',
  'emoji',
  'dateFormat',
  'signOff',
  'wordsToUse',
  'wordsToAvoid',
  'instructions',
  'examples',
] as const satisfies readonly (keyof ReplyStyle)[];
export type ReplyStyleKey = (typeof REPLY_STYLE_KEYS)[number];

const text = (max: number, message: string) =>
  z.preprocess((v) => (typeof v === 'string' ? v.trim() : v), z.string().max(max, message));

/** Trimmed, blank entries dropped, repeats (ignoring case) dropped. */
function tidyList(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      out.push(item);
      continue;
    }
    const trimmed = item.trim();
    const key = trimmed.toLowerCase();
    if (trimmed === '' || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

const phraseList = z.preprocess(
  tidyList,
  z
    .array(
      z
        .string()
        .max(REPLY_STYLE_LIMITS.wordMax, REPLY_STYLE_COPY.wordLong)
        .regex(/^[^\r\n]*$/, REPLY_STYLE_COPY.wordLines),
    )
    .max(REPLY_STYLE_LIMITS.wordsMax, REPLY_STYLE_COPY.wordsMany),
);
const exampleList = z.preprocess(
  tidyList,
  z
    .array(z.string().max(REPLY_STYLE_LIMITS.exampleMax, REPLY_STYLE_COPY.exampleLong))
    .max(REPLY_STYLE_LIMITS.examplesMax, REPLY_STYLE_COPY.examplesMany),
);

/** One schema per setting, without defaults (the style, voice and step schemas build on them). */
const FIELDS = {
  tone: z.enum(REPLY_TONES),
  length: z.enum(REPLY_LENGTHS),
  format: z.enum(REPLY_FORMATS),
  signOff: text(REPLY_STYLE_LIMITS.signOffMax, REPLY_STYLE_COPY.signOffLong),
  instructions: text(REPLY_STYLE_LIMITS.instructionsMax, REPLY_STYLE_COPY.instructionsLong),
  language: z.enum(REPLY_LANGUAGES),
  spelling: z.enum(REPLY_SPELLINGS),
  emoji: z.enum(REPLY_EMOJI),
  dateFormat: z.enum(REPLY_DATE_FORMATS),
  wordsToUse: phraseList,
  wordsToAvoid: phraseList,
  examples: exampleList,
} as const;

/** A whole style, as a voice holds it and a custom agent's `agents.reply_style` holds it. */
export const replyStyleSchema = z.strictObject({
  tone: FIELDS.tone.default(DEFAULT_REPLY_STYLE.tone),
  length: FIELDS.length.default(DEFAULT_REPLY_STYLE.length),
  format: FIELDS.format.default(DEFAULT_REPLY_STYLE.format),
  signOff: FIELDS.signOff.default(''),
  instructions: FIELDS.instructions.default(''),
  language: FIELDS.language.default(DEFAULT_REPLY_STYLE.language),
  spelling: FIELDS.spelling.default(DEFAULT_REPLY_STYLE.spelling),
  emoji: FIELDS.emoji.default(DEFAULT_REPLY_STYLE.emoji),
  dateFormat: FIELDS.dateFormat.default(DEFAULT_REPLY_STYLE.dateFormat),
  wordsToUse: FIELDS.wordsToUse.default([]),
  wordsToAvoid: FIELDS.wordsToAvoid.default([]),
  examples: FIELDS.examples.default([]),
});
export type ReplyStyleInput = z.input<typeof replyStyleSchema>;

/** A stored style; anything unreadable is the default, so a turn never fails on it. */
export function readReplyStyle(value: unknown): ReplyStyle {
  const parsed = replyStyleSchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : { ...DEFAULT_REPLY_STYLE };
}

/** Any of the settings, each optional (an agent's own settings over its voice, a step's changes). */
const partialStyleSchema = z.strictObject({
  tone: FIELDS.tone.optional(),
  length: FIELDS.length.optional(),
  format: FIELDS.format.optional(),
  signOff: FIELDS.signOff.optional(),
  instructions: FIELDS.instructions.optional(),
  language: FIELDS.language.optional(),
  spelling: FIELDS.spelling.optional(),
  emoji: FIELDS.emoji.optional(),
  dateFormat: FIELDS.dateFormat.optional(),
  wordsToUse: FIELDS.wordsToUse.optional(),
  wordsToAvoid: FIELDS.wordsToAvoid.optional(),
  examples: FIELDS.examples.optional(),
});

/**
 * D-230: what an agent on a shared voice sets for itself. Each setting given replaces the voice's;
 * the rest follow the voice, so a change to the voice reaches the agent from its next turn.
 */
export const voiceOverridesSchema = partialStyleSchema;
export type VoiceOverrides = z.output<typeof voiceOverridesSchema>;

/** Stored overrides; anything unreadable is none, so a turn never fails on it. */
export function readVoiceOverrides(value: unknown): VoiceOverrides {
  const parsed = voiceOverridesSchema.safeParse(value ?? {});
  if (!parsed.success) return {};
  return Object.fromEntries(
    Object.entries(parsed.data).filter(([, v]) => v !== undefined),
  ) as VoiceOverrides;
}

const sameSetting = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The voice's style with the agent's own settings applied. */
export function applyVoice(voice: ReplyStyle, overrides: VoiceOverrides): ReplyStyle {
  const style: ReplyStyle = { ...voice };
  for (const key of REPLY_STYLE_KEYS) {
    const value = overrides[key];
    if (value !== undefined) Object.assign(style, { [key]: value });
  }
  return style;
}

/** The settings of `style` that differ from the voice's: what an agent sets for itself. */
export function voiceOverridesFrom(voice: ReplyStyle, style: ReplyStyle): VoiceOverrides {
  const overrides: VoiceOverrides = {};
  for (const key of REPLY_STYLE_KEYS) {
    if (!sameSetting(voice[key], style[key])) Object.assign(overrides, { [key]: style[key] });
  }
  return overrides;
}

/**
 * The style an agent replies with (D-230): its voice with its own settings applied, or its own
 * style when it has no voice (`voiceStyle` null). Never throws.
 */
export function resolveReplyStyle(voiceStyle: unknown, agentStyle: unknown): ReplyStyle {
  if (voiceStyle === null || voiceStyle === undefined) return readReplyStyle(agentStyle);
  return applyVoice(readReplyStyle(voiceStyle), readVoiceOverrides(agentStyle));
}

/**
 * What a flow's agent step changes for that step: each setting given replaces the agent's; its
 * instructions are added after the agent's, its words and phrases are added to the agent's lists,
 * and its examples (when it has any) replace the agent's (D-222, D-231).
 */
export const replyStyleOverrideSchema = partialStyleSchema;
export type ReplyStyleOverride = z.infer<typeof replyStyleOverrideSchema>;

/** Both lists, repeats (ignoring case) dropped. */
function joinLists(base: readonly string[], more: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...base, ...(more ?? [])]) {
    const key = item.trim().toLowerCase();
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    out.push(item.trim());
  }
  return out;
}

/** The agent's style with a step's changes applied. */
export function applyReplyStyle(base: ReplyStyle, override?: ReplyStyleOverride): ReplyStyle {
  if (!override) return base;
  const examples = (override.examples ?? []).map((e) => e.trim()).filter((e) => e !== '');
  return {
    tone: override.tone ?? base.tone,
    length: override.length ?? base.length,
    format: override.format ?? base.format,
    signOff: override.signOff?.trim() ? override.signOff.trim() : base.signOff,
    instructions: [base.instructions, override.instructions?.trim() ?? '']
      .filter((s) => s !== '')
      .join('\n'),
    language: override.language ?? base.language,
    spelling: override.spelling ?? base.spelling,
    emoji: override.emoji ?? base.emoji,
    dateFormat: override.dateFormat ?? base.dateFormat,
    wordsToUse: joinLists(base.wordsToUse, override.wordsToUse),
    wordsToAvoid: joinLists(base.wordsToAvoid, override.wordsToAvoid),
    examples: examples.length > 0 ? examples : base.examples,
  };
}

/**
 * Email when the style says so, or when it matches the channel and the channel is an email. SMS and
 * WhatsApp conversations are always written as chat (D-240): an email on a phone reads wrong.
 */
export function replyWrittenAs(
  style: Pick<ReplyStyle, 'format'>,
  data: Readonly<Record<string, unknown>>,
): 'chat' | 'email' {
  if (messagingChannelOf(data) !== null) return 'chat';
  if (style.format !== 'channel') return style.format;
  return typeof data.channel === 'string' && /email/i.test(data.channel) ? 'email' : 'chat';
}

/** One line for lists of voices: "Friendly · Medium · Match the guest". */
export function replyStyleSummary(style: ReplyStyle): string {
  return [
    REPLY_TONE_LABELS[style.tone],
    REPLY_LENGTH_LABELS[style.length],
    REPLY_LANGUAGE_LABELS[style.language],
  ].join(' · ');
}

/** D-240: the length an SMS reply should keep to (two text messages). */
export const SMS_REPLY_CHARS = 320;

/** D-240: the longest text Weir sends as one SMS reply (HubSpot splits it into parts). */
export const SMS_MAX_CHARS = 1600;

/**
 * The phone messaging channel of a guest message's `data.channel` (`HubSpot SMS`, `HubSpot
 * WhatsApp`, the Playground's `SMS` and `WhatsApp`), or null for any other channel (D-240).
 */
export function messagingChannelOf(
  data: Readonly<Record<string, unknown>>,
): 'sms' | 'whatsapp' | null {
  if (typeof data.channel !== 'string') return null;
  if (/\bsms\b/i.test(data.channel)) return 'sms';
  if (/whats\s?app/i.test(data.channel)) return 'whatsapp';
  return null;
}
