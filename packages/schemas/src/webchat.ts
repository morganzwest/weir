// Web chat channel and Playground inputs (SPEC FR-46, FR-113, D-27, D-124). zod at the boundary:
// the api validates signed deliveries with these, the console's server actions the Playground's.

import { z } from 'zod';
import { typeIdString } from './event';
import { HUBSPOT_CONVERSATION_PREFIX } from './integrations';

/** The event every web chat message becomes (D-124). */
export const GUEST_MESSAGE_EVENT = 'guest.message.received';

/** `data.channel` of web chat messages, as the prototype writes it. */
export const WEBCHAT_CHANNEL_LABEL = 'Web chat';

/** Source label of Playground messages (prototype agents-pages §2.3, D-27). */
export const PLAYGROUND_SOURCE_LABEL = 'Web chat (playground)';

/** Playground conversations start with this (D-124). */
export const PLAYGROUND_CONVERSATION_PREFIX = 'play-';

/** Longest guest message, as a turn stores it (D-123) and a conversation message holds it. */
export const GUEST_MESSAGE_MAX_CHARS = 4_000;

/** Largest signed delivery body the hooks endpoints read. */
export const HOOK_BODY_MAX_BYTES = 64 * 1024;

/** Random, opaque, chosen by the widget (or the server, in the Playground). */
export const conversationIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,100}$/, 'Use 8 to 100 letters, digits, dashes or underscores');

const optionalText = (max: number) => z.string().trim().min(1).max(max).optional();

/** Who the guest is. Only the name is required (D-27). */
export const webchatGuestSchema = z.strictObject({
  name: z.string().trim().min(1, 'Enter the guest’s name').max(100),
  reservationId: optionalText(40),
  unit: optionalText(60),
  email: z.email().max(200).optional(),
  phone: z
    .string()
    .regex(/^\+?[0-9 ().-]{7,30}$/, 'Enter a phone number')
    .optional(),
});
export type WebchatGuest = z.infer<typeof webchatGuestSchema>;

const messageText = z
  .string()
  .trim()
  .min(1, 'Type a message')
  .max(GUEST_MESSAGE_MAX_CHARS, `Messages can be at most ${GUEST_MESSAGE_MAX_CHARS} characters`);

/** Body of `POST /v1/hooks/{workspaceId}/{slug}` on a web chat channel (D-124). */
export const webchatInboundSchema = z.strictObject({
  /** The widget's ID for this message: a resend within the window is a duplicate (D-06). */
  messageId: z.string().regex(/^[\x21-\x7e]{1,100}$/, 'Use 1 to 100 printable characters'),
  // D-218: conversations starting `hubspot-` are HubSpot's and reply through HubSpot.
  conversationId: conversationIdSchema.refine(
    (id) => !id.startsWith(HUBSPOT_CONVERSATION_PREFIX),
    'Conversation IDs starting hubspot- are reserved',
  ),
  message: messageText,
  guest: webchatGuestSchema,
});
export type WebchatInbound = z.infer<typeof webchatInboundSchema>;

/** Body of `POST /v1/hooks/{workspaceId}/{slug}/replies` (D-124). */
export const webchatRepliesQuerySchema = z.strictObject({
  conversationId: conversationIdSchema,
  /** Return replies after this message. */
  after: typeIdString('msg').optional(),
});
export type WebchatRepliesQuery = z.infer<typeof webchatRepliesQuerySchema>;

/** Channels the Playground can send as (D-222), so agents can be tried on email as well as chat. */
export const PLAYGROUND_CHANNELS = ['webchat', 'email', 'whatsapp', 'sms'] as const;
export type PlaygroundChannel = (typeof PLAYGROUND_CHANNELS)[number];

/** The `data.channel` each Playground channel writes. */
export const PLAYGROUND_CHANNEL_LABELS: Readonly<Record<PlaygroundChannel, string>> = {
  webchat: WEBCHAT_CHANNEL_LABEL,
  email: 'Email',
  whatsapp: 'WhatsApp',
  sms: 'SMS',
};

/** Longest email subject a guest message carries. */
export const GUEST_SUBJECT_MAX_CHARS = 200;

/** What the Playground sends (prototype agents-pages §2.3, D-27, D-124, D-222). */
export const playgroundMessageSchema = z.strictObject({
  /** Omitted for the first message of a new conversation; the server makes one. */
  conversationId: conversationIdSchema.optional(),
  /** The browser's ID for this message, so a double submit is one event (D-06). */
  clientMessageId: z.uuid(),
  message: messageText,
  guest: webchatGuestSchema.pick({ name: true, reservationId: true, unit: true }),
  /** Web chat when omitted. */
  channel: z.enum(PLAYGROUND_CHANNELS).optional(),
  /** Email only. */
  subject: optionalText(GUEST_SUBJECT_MAX_CHARS),
  /** D-322: reply with the agent's draft instead of the live version. */
  useDraft: z.boolean().optional(),
});
export type PlaygroundMessageInput = z.infer<typeof playgroundMessageSchema>;

/** Event data of a guest message (prototype agents-pages §2.3). */
export function guestMessageData(
  conversationId: string,
  guest: WebchatGuest,
  message: string,
  /** D-222: another channel than web chat, and an email's subject. */
  options: { channel?: string; subject?: string | undefined } = {},
): Record<string, unknown> {
  return {
    conversationId,
    channel: options.channel ?? WEBCHAT_CHANNEL_LABEL,
    ...(options.subject ? { subject: options.subject } : {}),
    guestName: guest.name,
    ...(guest.reservationId ? { reservationId: guest.reservationId } : {}),
    ...(guest.unit ? { unit: guest.unit } : {}),
    ...(guest.email ? { email: guest.email } : {}),
    ...(guest.phone ? { phone: guest.phone } : {}),
    message,
  };
}
