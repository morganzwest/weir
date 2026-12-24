// The voice editor's "More settings" (D-310): every reply setting except tone, length and format,
// and whether any of them differs from the default, so the section opens when it has something.

import { DEFAULT_REPLY_STYLE, type ReplyStyle, type ReplyStyleKey } from '@weir/schemas';

export const MORE_STYLE_KEYS = [
  'language',
  'spelling',
  'emoji',
  'dateFormat',
  'signOff',
  'wordsToUse',
  'wordsToAvoid',
  'instructions',
  'examples',
] as const satisfies readonly ReplyStyleKey[];

const tidy = (value: unknown) =>
  Array.isArray(value)
    ? value.map((v) => String(v).trim()).filter(Boolean)
    : typeof value === 'string'
      ? value.trim()
      : value;

/** Whether any "More settings" value differs from the default (blank lines and spaces aside). */
export function moreSettingsChanged(style: ReplyStyle): boolean {
  return MORE_STYLE_KEYS.some(
    (key) => JSON.stringify(tidy(style[key])) !== JSON.stringify(tidy(DEFAULT_REPLY_STYLE[key])),
  );
}
