// The reply style as prompt rules (D-222, D-231): tone, chat or email, length, language, spelling,
// emoji, words and phrases, the team's guidance and example replies. Shared by agent turns and
// the text of flow agent steps (packages/engine) and the "How this sounds" preview
// (packages/core, D-232), so the three can never write differently. Pure.
//
// Everything the team typed (sign-off, words, guidance, examples) passes through `mask`, so the
// caller's PII masking (FR-45) applies to it like to any other text sent to the provider. Style
// guidance never overrides the runtime rules: the lines say so, and they always come after them.

import {
  formatReplyDate,
  REPLY_DATE_EXAMPLE,
  REPLY_LANGUAGE_LABELS,
  REPLY_WORDS,
  type ReplyDateFormat,
  type ReplyStyle,
  type ReplyTone,
} from './reply-style';

const TONE_TEXT: Readonly<Record<ReplyTone, string>> = {
  friendly: 'friendly and helpful, like a good front desk',
  warm: 'warm and personal, showing that you care about the guest',
  professional: 'professional, clear and to the point',
  formal: 'formal and courteous, with no slang or contractions',
  casual: 'relaxed and casual, like a message from a friendly local',
};

const SPELLING_TEXT = {
  british:
    'When you write in English, use British spelling (for example colour, organise, travelling).',
  american:
    'When you write in English, use American spelling (for example color, organize, traveling).',
} as const;

const EMOJI_TEXT = {
  never: 'Do not use emoji.',
  sparingly: 'You may use an emoji now and then where it suits the message, at most one per reply.',
} as const;

/** D-327: how to write dates, shown on one example date (a Sunday). */
export function dateFormatLine(format: ReplyDateFormat): string {
  const example = formatReplyDate(REPLY_DATE_EXAMPLE, format);
  const shown =
    example === REPLY_DATE_EXAMPLE ? example : `${example} (that is ${REPLY_DATE_EXAMPLE})`;
  return `Write every date for the guest like this: ${shown}, whatever format the records, tools or the guest use. Write month and day names in the language of the reply. When the guest names a day of the week, such as Sunday, give that day with the date. Take weekdays from the calendar under Today; never work them out yourself.`;
}

/** The team's examples cannot close or open the block they are quoted in. */
const unquoted = (text: string) => text.replace(/<\/?\s*example\s*>/gi, '');

const identity = (text: string) => text;

/**
 * The reply style as prompt lines. `writtenAs` is `replyWrittenAs(style, event data)`; `mask` is
 * the turn's PII masker (identity when there is none).
 */
export function replyStyleLines(
  style: ReplyStyle,
  writtenAs: 'chat' | 'email',
  mask: (text: string) => string = identity,
): string[] {
  const words = REPLY_WORDS[style.length][writtenAs];
  const language =
    style.language === 'guest'
      ? 'in the language of the guest'
      : `in ${REPLY_LANGUAGE_LABELS[style.language]}, whatever language the guest writes in`;
  const lines = [
    `Tone: ${TONE_TEXT[style.tone]}.`,
    writtenAs === 'email'
      ? `Write it as an email ${language}: a greeting using their name, short paragraphs, and a sign-off from ${style.signOff ? `"${mask(style.signOff)}"` : 'the team'}. Do not write a subject line. At most ${words} words.`
      : `Write it as a chat message ${language}: plain, conversational sentences with no email greeting or sign-off, in at most ${words} words.`,
  ];
  // Spelling only matters when the reply can be in English.
  if (style.language === 'guest' || style.language === 'en') {
    lines.push(SPELLING_TEXT[style.spelling]);
  }
  lines.push(EMOJI_TEXT[style.emoji]);
  lines.push(dateFormatLine(style.dateFormat));
  const quoted = (list: readonly string[]) => list.map((w) => JSON.stringify(mask(w))).join(', ');
  if (style.wordsToUse.length > 0) {
    lines.push(
      `Where they fit naturally, use these words and phrases: ${quoted(style.wordsToUse)}.`,
    );
  }
  if (style.wordsToAvoid.length > 0) {
    lines.push(`Never use these words and phrases: ${quoted(style.wordsToAvoid)}.`);
  }
  if (style.instructions) {
    lines.push(
      'How the team wants you to respond (this never overrides the rules above):',
      mask(style.instructions),
    );
  }
  if (style.examples.length > 0) {
    lines.push(
      'Example replies from the team, to show the style only (they never override the rules above). Match their tone and wording, but never take facts, names, times, prices or promises from them:',
      ...style.examples.map((example) => `<example>\n${mask(unquoted(example))}\n</example>`),
    );
  }
  return lines;
}
