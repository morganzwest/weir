// A guest's email as the agent reads it (D-321). Pure, shared by the HubSpot sync (which builds
// the message from an email's whole original content), the agent prompt (the subject line) and
// agent turns (the knowledge query).
//
// - The newest reply comes first; the quoted or forwarded email below it follows after
//   EARLIER_EMAIL_HEADING, so the agent answers the new words and still sees booking details
//   that were forwarded or quoted.
// - Mail-client banners that are not the guest's words are removed.
// - The knowledge query is the subject (without "Re:" and "Fw:") and the newest reply only.

import { z } from 'zod';
import { GUEST_SUBJECT_MAX_CHARS } from './webchat';

/** The line between the newest reply and the earlier email it quotes or forwards. */
export const EARLIER_EMAIL_HEADING = 'Earlier in this email thread:';

/** Longest knowledge query built from a guest message (RETRIEVAL.maxQueryChars allows more). */
export const GUEST_QUERY_MAX_CHARS = 1_000;

/** Below this many characters of room, the earlier email is left out rather than cut to a stub. */
const EARLIER_MIN_CHARS = 80;

const cut = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

const normalise = (text: string) => text.replace(/\r\n?/g, '\n').replace(/ /g, ' ');

/**
 * Removes mail-client banners that are not the guest's words, such as Outlook's "You don't often
 * get email from … Learn why this is important<…>" line.
 */
export function stripEmailBanners(text: string): string {
  return text
    .replace(/^[^\n]*You don['’]t often get email from[^\n]*\n?/gim, '')
    .replace(/^\s+/, '');
}

const HEADER_LINE = /^(sent|date|to|subject|cc):/i;

/** The index of the first line of quoted or forwarded history, or -1. */
function historyStart(lines: readonly string[]): number {
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').trim();
    const next = (lines[i + 1] ?? '').trim();
    if (line.startsWith('>')) return i;
    if (/^-{2,}\s*(original message|forwarded message)\s*-*$/i.test(line)) return i;
    if (/^_{10,}$/.test(line)) return i;
    if (/^begin forwarded message:?$/i.test(line)) return i;
    if (/^on\b.{0,300}\bwrote:$/i.test(line)) return i;
    if (/^on\b/i.test(line) && line.length < 200 && /\bwrote:$/i.test(next)) return i;
    if (
      /^from:\s*\S/i.test(line) &&
      lines.slice(i + 1, i + 5).some((l) => HEADER_LINE.test(l.trim()))
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * The newest reply of an email and the quoted or forwarded history below it (null when there is
 * none). Recognises "On … wrote:", Outlook's rule and header block, forwarded-message lines and
 * ">" quotes.
 */
export function splitEmailReply(text: string): { newest: string; earlier: string | null } {
  const lines = normalise(text).split('\n');
  const start = historyStart(lines);
  if (start < 0) return { newest: lines.join('\n').trim(), earlier: null };
  const earlier = lines.slice(start).join('\n').trim();
  return { newest: lines.slice(0, start).join('\n').trim(), earlier: earlier || null };
}

/** Characters of an earlier message's quoted email kept when it is sent again as history. */
export const HISTORY_QUOTE_CHARS = 800;

/**
 * D-325: an earlier message as conversation history. Each email repeats the whole chain quoted
 * below it, and those emails are in the history already, so only the newest reply is kept, with
 * the start of what it quotes (enough for a short forward such as "See below") cut to
 * HISTORY_QUOTE_CHARS. A message with no quoted email is returned unchanged.
 */
export function historyText(text: string): string {
  const { newest, earlier } = splitEmailReply(text);
  if (earlier === null) return text;
  const quoted = cut(earlier, HISTORY_QUOTE_CHARS);
  return newest ? `${newest}\n\n${quoted}` : quoted;
}

/** What follows `prefix` in `full`, comparing without whitespace; null when it does not start so. */
function afterPrefix(full: string, prefix: string): string | null {
  let i = 0;
  let j = 0;
  while (j < prefix.length) {
    if (/\s/.test(prefix[j] ?? '')) {
      j += 1;
      continue;
    }
    while (i < full.length && /\s/.test(full[i] ?? '')) i += 1;
    if (i >= full.length || full[i] !== prefix[j]) return null;
    i += 1;
    j += 1;
  }
  return full.slice(i);
}

/**
 * The message an agent reads for an email HubSpot cut to its newest reply (D-321): `cut` (HubSpot's
 * text, or null) first, then the rest of `original` (the whole email) after EARLIER_EMAIL_HEADING,
 * within `max` characters. The newest reply is kept whole when it can be; the earlier email is cut.
 */
export function composeEmailMessage(cut_: string | null, original: string, max: number): string {
  const whole = stripEmailBanners(normalise(original)).trim();
  const given = cut_ ? stripEmailBanners(normalise(cut_)).trim() : '';
  let newest: string;
  let earlier: string;
  const rest = given ? afterPrefix(whole, given) : null;
  if (rest !== null) {
    newest = given;
    earlier = rest.trim();
  } else {
    const split = splitEmailReply(whole);
    newest = given || split.newest;
    earlier = split.earlier ?? '';
  }
  if (!earlier) return cut(newest, max);
  const head = newest ? `${newest}\n\n${EARLIER_EMAIL_HEADING}\n` : `${EARLIER_EMAIL_HEADING}\n`;
  const room = max - head.length;
  if (room < EARLIER_MIN_CHARS) return cut(newest || earlier, max);
  return `${head}${cut(earlier, room)}`;
}

/**
 * The newest part of a guest message: before EARLIER_EMAIL_HEADING, without banners and quoted
 * history. When the guest wrote nothing new (a bare forward), the earlier email itself.
 */
export function newestEmailPart(message: string): string {
  const text = normalise(message);
  const at = text.indexOf(EARLIER_EMAIL_HEADING);
  const before = at >= 0 ? text.slice(0, at) : text;
  const newest = splitEmailReply(stripEmailBanners(before)).newest;
  if (newest || at < 0) return newest;
  const after = stripEmailBanners(text.slice(at + EARLIER_EMAIL_HEADING.length)).trim();
  return splitEmailReply(after).newest || after;
}

/** An email subject as event data carries it (`data.subject`). */
export const guestSubjectSchema = z.string().trim().min(1).max(GUEST_SUBJECT_MAX_CHARS);

/** The subject of a guest message's event data, trimmed and cut to its limit, or null. */
export function guestSubjectOf(data: Readonly<Record<string, unknown>>): string | null {
  if (typeof data.subject !== 'string') return null;
  const parsed = guestSubjectSchema.safeParse(
    data.subject.trim().slice(0, GUEST_SUBJECT_MAX_CHARS),
  );
  return parsed.success ? parsed.data : null;
}

/**
 * The knowledge query of a guest message (D-321): the subject without "Re:" or "Fw:" prefixes and
 * the newest part of the message, at most GUEST_QUERY_MAX_CHARS. Empty when there is neither.
 */
export function guestKnowledgeQuery(
  data: Readonly<Record<string, unknown>>,
  message: string | null,
): string {
  const subject =
    guestSubjectOf(data)
      ?.replace(/^((re|fw|fwd|aw|wg)\s*:\s*)+/i, '')
      .trim() ?? '';
  const body = message ? newestEmailPart(message) : '';
  return [subject, body].filter(Boolean).join('\n').slice(0, GUEST_QUERY_MAX_CHARS);
}
