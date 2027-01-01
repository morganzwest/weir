// Text that PostgreSQL can store. A jsonb column refuses half of a surrogate pair (an emoji cut in
// two) and U+0000, and a text column refuses U+0000. A refused save would fail every attempt of a
// turn, after its tool has run (ADR 0008). Pure.

/** `text` without U+0000, and with U+FFFD for each half of a surrogate pair. */
const storable = (text: string): string =>
  text.replaceAll('\u0000', '').replace(/\p{Surrogate}/gu, '\ufffd');

/** At most `max` UTF-16 units of `text` that PostgreSQL can store; never half a character. */
export function cutText(text: string, max: number): string {
  const clean = storable(text);
  if (clean.length <= max) return clean;
  const splits = (clean.codePointAt(max - 1) ?? 0) > 0xffff;
  return clean.slice(0, splits ? max - 1 : max);
}
