// What an agent is told about a guest message's channel and attachments (D-239, D-240). SMS and
// WhatsApp replies are plain chat text, and an SMS reply is kept short; attachments are described
// by name and type only (the files stay in HubSpot and are never read into the prompt).
// D-321: the agent is told when the team already has the guest's phone number or email address
// from the conversation (never the number or address itself), so it does not ask for them.

import {
  guestAttachmentsOf,
  messagingChannelOf,
  NO_REPLY_MARK,
  SMS_REPLY_CHARS,
} from '@weir/schemas';

/** D-321: on SMS and WhatsApp the guest's number is the conversation itself. */
const PHONE_KNOWN_LINES = [
  'The guest is messaging from their own phone number, which the team already has from this conversation. Never ask for their phone number.',
  'If they ask for a call, pass it to the team (hand it off) and say the guest wants a call back on the number they are messaging from.',
] as const;

/** D-321: an email's sender address is known to the team. */
const EMAIL_KNOWN_LINE =
  'The team already has the guest’s email address from this conversation. Never ask for it.';

/**
 * Extra "How to reply" lines for SMS and WhatsApp conversations (D-240), and (D-321) that the
 * team already has the guest's phone number or email address.
 */
export function messagingLines(data: Readonly<Record<string, unknown>>): string[] {
  const channel = messagingChannelOf(data);
  if (channel === 'sms') {
    return [
      `The guest is writing by SMS: plain text only, no formatting or emoji, and at most ${SMS_REPLY_CHARS} characters.`,
      ...PHONE_KNOWN_LINES,
    ];
  }
  if (channel === 'whatsapp') {
    return [
      'The guest is writing on WhatsApp: plain text only, with no markdown formatting.',
      ...PHONE_KNOWN_LINES,
    ];
  }
  if (!isEmailConversation(data)) return [];
  const emailKnown = typeof data.email === 'string' && data.email.trim().length > 0;
  return [...(emailKnown ? [EMAIL_KNOWN_LINE] : []), NO_REPLY_LINE];
}

/** The guest message came in by email. */
function isEmailConversation(data: Readonly<Record<string, unknown>>): boolean {
  return typeof data.channel === 'string' && /email/i.test(data.channel);
}

/**
 * D-325: by email only (chat replies may be written live), the agent may decide the newest email
 * needs no answer; the runtime then sends nothing.
 */
export const NO_REPLY_LINE = `If the newest email needs no answer at all, write exactly ${NO_REPLY_MARK} and nothing else: an automatic reply (out of office, delivery notice), an email between colleagues or copied to us for information only, our own team's email quoted back, or a closing thank-you or acknowledgement that asks for nothing. When in doubt, reply.`;

/**
 * The attachments line of the guest's message (D-239): names and types only, or null when there
 * are none. The caller masks it like the message.
 */
export function attachmentsLine(data: Readonly<Record<string, unknown>>): string | null {
  const attachments = guestAttachmentsOf(data);
  if (attachments.length === 0) return null;
  const list = attachments.map((a) => `${a.name} (${a.type})`).join(', ');
  return `[The guest attached ${attachments.length === 1 ? 'a file' : `${attachments.length} files`}: ${list}. You cannot open attachments; if you need what is in them, ask the guest to describe it.]`;
}
