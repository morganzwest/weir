// Shadow mode (D-320): a HubSpot conversation thread as the replay reads it. Pure.
//
// - Guest messages are the thread's incoming messages; the team's replies its outgoing ones
//   (whoever sent them in HubSpot, the connection's own "reply as" user included: that is what
//   the guest read). Internal comments, archived messages and empty messages are left out.
// - Rich text becomes plain text; each message is cut to SHADOW_LIMITS.messageChars and the
//   thread to SHADOW_LIMITS.threadMessages messages, oldest first.

import { guestText, type HubspotMessage, stripEmailBanners } from '@weir/integrations';
import { SHADOW_LIMITS, type ShadowThreadMessage } from '@weir/schemas';

const cut = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

/** Postgres text and jsonb cannot hold NUL; some mail clients put them in emails (D-325). */
export const withoutNul = (text: string) => text.replaceAll(String.fromCharCode(0), '');

export interface ImportedShadowThread {
  messages: ShadowThreadMessage[];
  /** The guest's name as HubSpot gives it on their first message, or null. */
  guestName: string | null;
  /** Who on the team replied first, or null. */
  handledBy: string | null;
  /** The channel of the first guest message (a HubSpot channel ID), or null. */
  channelId: string | null;
}

/**
 * The replay's thread from a HubSpot thread's messages (any order). `subject` (the ticket's, when
 * known) heads the first guest message, as the team saw it in the inbox: it often carries the
 * booking reference. Mail-client banners are removed.
 */
export function shadowThreadFromHubspot(
  all: readonly HubspotMessage[],
  subject: string | null = null,
): ImportedShadowThread {
  const messages: ShadowThreadMessage[] = [];
  let guestName: string | null = null;
  let handledBy: string | null = null;
  let channelId: string | null = null;
  const ordered = [...all]
    .filter((m) => m.type === 'MESSAGE' && !m.archived)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const m of ordered) {
    if (messages.length >= SHADOW_LIMITS.threadMessages) break;
    const from = m.direction === 'INCOMING' ? 'guest' : m.direction === 'OUTGOING' ? 'team' : null;
    if (!from) continue;
    // Not guestText's 4,000-character cut: whole emails are kept up to SHADOW_LIMITS.messageChars.
    const raw = withoutNul(m.text?.replace(/\r\n/g, '\n').trim() || guestText(m) || '').trim();
    let text = raw ? stripEmailBanners(raw) : '';
    if (!text) continue;
    const heading = withoutNul(m.subject ?? subject ?? '').trim();
    if (from === 'guest' && !messages.some((x) => x.from === 'guest') && heading) {
      text = `Subject: ${heading}\n\n${text}`;
    }
    const name = withoutNul(m.senders[0]?.name ?? '').trim() || null;
    const author = from === 'team' && name ? cut(name, SHADOW_LIMITS.nameChars) : null;
    if (from === 'guest' && guestName === null && name) {
      guestName = cut(name, SHADOW_LIMITS.nameChars);
    }
    if (from === 'guest' && channelId === null) channelId = m.channelId;
    if (from === 'team' && handledBy === null && author) handledBy = author;
    messages.push({
      from,
      text: cut(text, SHADOW_LIMITS.messageChars),
      at: new Date(m.createdAt).toISOString(),
      author,
    });
  }
  return { messages, guestName, handledBy, channelId };
}
