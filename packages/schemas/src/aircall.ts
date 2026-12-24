// Aircall (D-351): a workspace connects an Aircall company with an API ID and API token (Basic
// auth). Weir creates its own Aircall webhook at connect time and keeps the token Aircall gives it;
// each call or contact event Aircall sends is checked against that token and published through the
// gateway as a Weir event (source `channel`, the connection as the `integration` principal).
// Built-in actions, off by default, are connector contracts `<prefix>.<action>` like HubSpot's
// (D-243): comment on a call, tag a call, create or update a contact, show an insight card.
//
// Aircall facts this relies on (https://developer.aircall.io/api-references/): Basic auth with
// `api_id:api_token`; 120 requests a minute per company; a webhook payload is
// `{resource, event, timestamp, token, data}` with no signature, the `token` being the webhook's own
// secret; delivery is at least once, unordered, with a 5-second timeout and up to 50 retries before
// Aircall turns the webhook off. A missed inbound call is a `call.ended` whose `answered_at` is
// null (Aircall sets `missed_call_reason`).
//
// Event data never carries Aircall's recording or voicemail links (short-lived, and recordings of
// people); phone numbers and names are personal data and stay out of logs, spans and errors.

import { z } from 'zod';
import {
  type ContractField,
  type ContractJsonSchema,
  type ContractRisk,
  contractJsonSchema,
} from './contract';

export const AIRCALL_API_ORIGIN = 'https://api.aircall.io';
export const AIRCALL_API_HOST = 'api.aircall.io';

/** Weir events an Aircall connection publishes. */
export const AIRCALL_EVENTS = [
  'aircall.call.missed',
  'aircall.call.ended',
  'aircall.voicemail.left',
  'aircall.call.tagged',
  'aircall.contact.created',
] as const;
export type AircallEventName = (typeof AIRCALL_EVENTS)[number];

export const isAircallEvent = (value: unknown): value is AircallEventName =>
  typeof value === 'string' && (AIRCALL_EVENTS as readonly string[]).includes(value);

/** Aircall's webhook events Weir's webhook subscribes to. */
export const AIRCALL_WEBHOOK_EVENTS = [
  'call.ended',
  'call.voicemail_left',
  'call.tagged',
  'contact.created',
] as const;

export const AIRCALL_LIMITS = {
  nameMin: 3,
  nameMax: 100,
  /** Aircall API IDs and tokens are short; anything longer is a paste mistake. */
  credentialMax: 200,
  /** Largest Aircall webhook body the api reads. */
  webhookBodyMaxBytes: 256 * 1024,
  errorMax: 300,
  /** Characters of one comment (Aircall keeps at most five per call). */
  commentMax: 5_000,
  /** Lines of an insight card (Aircall refuses a card over 10 KB). */
  insightLinesMax: 10,
  insightTextMax: 300,
  /** Phone numbers, emails and tags carried in event data. */
  listMax: 10,
} as const;

/** The api path Aircall calls for a connection. */
export const aircallWebhookPath = (connectionId: string): string =>
  `/v1/hooks/aircall/${connectionId}`;
/** The API ID and token, sealed together as JSON. */
export const aircallCredentialsPurpose = (id: string): string => `aircall-connection:${id}`;
/** The token Aircall puts in each webhook payload. */
export const aircallWebhookTokenPurpose = (id: string): string => `aircall-webhook:${id}`;

// ---------------------------------------------------------------------------------------------
// Webhook payloads

const idOf = z.union([
  z.number().int().nonnegative(),
  z
    .string()
    .regex(/^\d{1,20}$/)
    .transform(Number),
]);
const shortText = (max: number) =>
  z
    .string()
    .nullish()
    .transform((v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null));
const epoch = z
  .number()
  .nullish()
  .transform((v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null));

/** Envelope of every Aircall webhook call. */
export const aircallWebhookEnvelopeSchema = z.object({
  resource: z.string().max(50),
  event: z.string().max(100),
  timestamp: z.number().int().nonnegative(),
  token: z.string().min(1).max(AIRCALL_LIMITS.credentialMax),
  data: z.record(z.string(), z.unknown()),
});
export type AircallWebhookEnvelope = z.infer<typeof aircallWebhookEnvelopeSchema>;

const labelled = z
  .array(z.object({ value: z.string().max(320).nullish() }).passthrough())
  .nullish()
  .transform((items) =>
    (items ?? [])
      .map((i) => i.value?.trim() ?? '')
      .filter(Boolean)
      .slice(0, AIRCALL_LIMITS.listMax),
  );

const contactSchema = z
  .object({
    id: idOf,
    first_name: shortText(255),
    last_name: shortText(255),
    company_name: shortText(255),
    phone_numbers: labelled,
    emails: labelled,
  })
  .passthrough();

const callSchema = z
  .object({
    id: idOf,
    direction: z.enum(['inbound', 'outbound']),
    status: shortText(50),
    missed_call_reason: shortText(50),
    started_at: epoch,
    answered_at: epoch,
    ended_at: epoch,
    duration: z.number().nullish(),
    raw_digits: shortText(100),
    voicemail: z.string().nullish(),
    recording: z.string().nullish(),
    number: z
      .object({ id: idOf, name: shortText(200), digits: shortText(100) })
      .passthrough()
      .nullish()
      .catch(null),
    user: z
      .object({ id: idOf, name: shortText(200) })
      .passthrough()
      .nullish()
      .catch(null),
    contact: contactSchema.nullish().catch(null),
    tags: z
      .array(z.object({ id: idOf, name: shortText(200) }).passthrough())
      .nullish()
      .catch(null),
  })
  .passthrough();

/** A contact as Weir events carry it. */
export interface AircallContactData {
  contactId: string;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  phoneNumbers: string[];
  emails: string[];
}

/** A call as Weir events carry it. Times are ISO 8601 UTC. */
export interface AircallCallData {
  callId: string;
  direction: 'inbound' | 'outbound';
  status: string | null;
  /** Aircall's reason for a missed inbound call; null when it was answered. */
  missedReason: string | null;
  startedAt: string | null;
  answeredAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
  /** The other party's number in international format, or `anonymous`. */
  externalNumber: string | null;
  /** The Aircall number (line) the call went through. */
  line: { id: string; name: string | null; digits: string | null } | null;
  /** The Aircall user who took or made the call. */
  agent: { id: string; name: string | null } | null;
  contact: AircallContactData | null;
  tags: { id: string; name: string | null }[];
  hasVoicemail: boolean;
  hasRecording: boolean;
}

export interface AircallPublication {
  name: AircallEventName;
  data: { call: AircallCallData } | { contact: AircallContactData };
  /** The gateway's channel idempotency basis: one per call or contact... */
  conversationId: string;
  /** ...and per thing that happened to it, so a redelivery publishes nothing new. */
  clientMessageId: string;
}

const iso = (seconds: number | null) =>
  seconds === null ? null : new Date(Math.round(seconds * 1000)).toISOString();

function contactData(contact: z.infer<typeof contactSchema>): AircallContactData {
  return {
    contactId: String(contact.id),
    firstName: contact.first_name,
    lastName: contact.last_name,
    company: contact.company_name,
    phoneNumbers: contact.phone_numbers,
    emails: contact.emails,
  };
}

function callData(call: z.infer<typeof callSchema>): AircallCallData {
  const answered = call.answered_at !== null;
  return {
    callId: String(call.id),
    direction: call.direction,
    status: call.status,
    missedReason: answered ? null : call.missed_call_reason,
    startedAt: iso(call.started_at),
    answeredAt: iso(call.answered_at),
    endedAt: iso(call.ended_at),
    durationSeconds:
      typeof call.duration === 'number' && Number.isFinite(call.duration) && call.duration >= 0
        ? Math.round(call.duration)
        : null,
    externalNumber: call.raw_digits,
    line: call.number
      ? { id: String(call.number.id), name: call.number.name, digits: call.number.digits }
      : null,
    agent: call.user ? { id: String(call.user.id), name: call.user.name } : null,
    contact: call.contact ? contactData(call.contact) : null,
    tags: (call.tags ?? [])
      .slice(0, AIRCALL_LIMITS.listMax)
      .map((t) => ({ id: String(t.id), name: t.name })),
    hasVoicemail: typeof call.voicemail === 'string' && call.voicemail.length > 0,
    hasRecording: typeof call.recording === 'string' && call.recording.length > 0,
  };
}

/**
 * An inbound call nobody answered is missed (Aircall: `answered_at` null and a
 * `missed_call_reason`). Outbound calls are never missed: an unanswered outbound call is ended.
 */
export const isMissedCall = (call: AircallCallData): boolean =>
  call.direction === 'inbound' && call.answeredAt === null;

/** FNV-1a (32 bits) as hex: a short stable digest that also runs in the browser. */
function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** The call's tag IDs as a stable key, so tagging again with a new tag publishes again. */
function tagsKey(call: AircallCallData): string {
  const ids = call.tags
    .map((t) => t.id)
    .sort()
    .join('.');
  return ids.length <= 120 ? ids || 'none' : `h${fnv1a(ids)}`;
}

/**
 * What one Aircall webhook payload publishes, or null for an event Weir does not publish, one the
 * connection turned off, or data that is not a call or contact. Aircall's `call.ended` becomes
 * `aircall.call.missed` for a missed inbound call and `aircall.call.ended` otherwise, never both.
 */
export function aircallPublicationOf(
  envelope: Pick<AircallWebhookEnvelope, 'event' | 'data'>,
  enabled: readonly AircallEventName[],
): AircallPublication | null {
  const pick = (
    name: AircallEventName,
    publication: Omit<AircallPublication, 'name'>,
  ): AircallPublication | null => (enabled.includes(name) ? { name, ...publication } : null);

  if (envelope.event === 'contact.created') {
    const parsed = contactSchema.safeParse(envelope.data);
    if (!parsed.success) return null;
    const contact = contactData(parsed.data);
    return pick('aircall.contact.created', {
      data: { contact },
      conversationId: `aircall-contact-${contact.contactId}`,
      clientMessageId: 'created',
    });
  }
  if (!(AIRCALL_WEBHOOK_EVENTS as readonly string[]).includes(envelope.event)) return null;
  const parsed = callSchema.safeParse(envelope.data);
  if (!parsed.success) return null;
  const call = callData(parsed.data);
  const conversationId = `aircall-call-${call.callId}`;
  switch (envelope.event) {
    case 'call.ended':
      return isMissedCall(call)
        ? pick('aircall.call.missed', { data: { call }, conversationId, clientMessageId: 'missed' })
        : pick('aircall.call.ended', { data: { call }, conversationId, clientMessageId: 'ended' });
    case 'call.voicemail_left':
      return pick('aircall.voicemail.left', {
        data: { call },
        conversationId,
        clientMessageId: 'voicemail',
      });
    case 'call.tagged':
      return pick('aircall.call.tagged', {
        data: { call },
        conversationId,
        clientMessageId: `tagged-${tagsKey(call)}`,
      });
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Actions (connector contracts, as D-243)

export const AIRCALL_ACTIONS = [
  'comment_call',
  'tag_call',
  'upsert_contact',
  'insight_card',
] as const;
export type AircallActionName = (typeof AIRCALL_ACTIONS)[number];

export const isAircallAction = (value: unknown): value is AircallActionName =>
  typeof value === 'string' && (AIRCALL_ACTIONS as readonly string[]).includes(value);

/** Default prefix of a connection's action contracts; the next free one is `aircall_2`. */
export const AIRCALL_ACTION_PREFIX = 'aircall';

export interface AircallActionDefinition {
  name: AircallActionName;
  title: string;
  description: string;
  fields: ContractField[];
  risk: ContractRisk;
  /** Repeating a call with the same key changes nothing (it looks first). */
  repeatSafe: boolean;
  outputSchema: Record<string, unknown>;
}

const text = (name: string, description: string, required = false): ContractField => ({
  name,
  type: 'string',
  required,
  description,
});

const CALL_FIELD = text(
  'call',
  'The Aircall call ID, such as data.call.callId of an aircall.* event.',
  true,
);

export const AIRCALL_ACTION_DEFINITIONS: Readonly<
  Record<AircallActionName, AircallActionDefinition>
> = {
  comment_call: {
    name: 'comment_call',
    title: 'Add a note to a call',
    description:
      'Adds a note to an Aircall call, shown to the team in Aircall. Aircall keeps at most five notes per call and they cannot be changed. A repeated call for the same flow step or agent call does not add it twice.',
    fields: [CALL_FIELD, text('note', 'The note’s text.', true)],
    risk: 'low',
    repeatSafe: true,
    outputSchema: {
      type: 'object',
      properties: {
        callId: { type: 'string' },
        added: {
          type: 'boolean',
          description: 'False when this note was already on the call, so nothing was added.',
        },
      },
      required: ['callId', 'added'],
    },
  },
  tag_call: {
    name: 'tag_call',
    title: 'Tag a call',
    description:
      'Adds a tag to an Aircall call. The tag must already exist in Aircall (admins create tags in the Aircall dashboard). Tagging a call that has the tag changes nothing.',
    fields: [CALL_FIELD, text('tag', 'The tag’s name, as in Aircall, or its Aircall ID.', true)],
    risk: 'low',
    repeatSafe: true,
    outputSchema: {
      type: 'object',
      properties: {
        callId: { type: 'string' },
        tagId: { type: 'string' },
        tagged: { type: 'boolean', description: 'False when the call already had the tag.' },
      },
      required: ['callId', 'tagId', 'tagged'],
    },
  },
  upsert_contact: {
    name: 'upsert_contact',
    title: 'Create or update a contact',
    description:
      'Finds the shared Aircall contact with the phone number and updates its name, company and information, or creates the contact when there is none. Fields left empty are not changed.',
    fields: [
      text(
        'phone',
        'The contact’s phone number in international format, such as +447700900123.',
        true,
      ),
      text('firstName', 'First name.'),
      text('lastName', 'Last name.'),
      text('company', 'Company name.'),
      { ...text('email', 'Email address, added when the contact is created.'), format: 'email' },
      text(
        'information',
        'Free text shown on the contact in Aircall, such as a booking reference.',
      ),
    ],
    risk: 'medium',
    repeatSafe: true,
    outputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The contact’s Aircall ID.' },
        created: {
          type: 'boolean',
          description: 'False when a contact with the number existed and was updated.',
        },
      },
      required: ['id', 'created'],
    },
  },
  insight_card: {
    name: 'insight_card',
    title: 'Show an insight card',
    description:
      'Shows a card to the person on an ongoing Aircall call, such as a booking summary. Aircall shows cards only while the call is going on and does not keep them. Calling it again shows the card again.',
    fields: [
      CALL_FIELD,
      text('title', 'The card’s heading, such as "Booking BK-1042".', true),
      {
        name: 'lines',
        type: 'list',
        required: false,
        description: `Up to ${AIRCALL_LIMITS.insightLinesMax} lines, each a label and a text, with an optional https link.`,
        items: {
          type: 'object',
          fields: [
            text('label', 'What the line is, such as "Arrival".'),
            text('text', 'The value, such as "14 December".', true),
            text('link', 'An https address the line opens.'),
          ],
        },
      },
      text('link', 'An https address the heading opens, such as the booking in your system.'),
    ],
    risk: 'low',
    repeatSafe: false,
    outputSchema: {
      type: 'object',
      properties: {
        callId: { type: 'string' },
        shown: { type: 'boolean', description: 'True once Aircall accepted the card.' },
      },
      required: ['callId', 'shown'],
    },
  },
};

/** `<prefix>.<action>`: the action's contract name (an event name, FR-21). */
export const aircallActionContractName = (prefix: string, action: AircallActionName): string =>
  `${prefix}.${action}`;

/** The action's arguments as JSON Schema, for the builder's `mcp` step. */
export function aircallActionInputSchema(
  prefix: string,
  action: AircallActionName,
): ContractJsonSchema {
  return contractJsonSchema(
    aircallActionContractName(prefix, action),
    AIRCALL_ACTION_DEFINITIONS[action].fields,
  );
}

/** Change one action of a connection (Owner and Admin). */
export const updateAircallActionSchema = z.strictObject({
  enabled: z.boolean().optional(),
  /** The admin's tier; null puts the action's own back. */
  riskOverride: z.enum(['low', 'medium', 'high']).nullable().optional(),
  /** Agents' calls wait for a person (a flow with an approval step) instead of running. */
  requireApproval: z.boolean().optional(),
});
export type UpdateAircallActionInput = z.input<typeof updateAircallActionSchema>;

// ---------------------------------------------------------------------------------------------
// Connections

export const AIRCALL_STATUSES = ['active', 'paused', 'failed'] as const;
export type AircallStatus = (typeof AIRCALL_STATUSES)[number];

export const AIRCALL_COPY = {
  notFound: 'Aircall connection not found.',
  actionNotFound: 'Aircall action not found.',
  nameShort: `Use at least ${AIRCALL_LIMITS.nameMin} characters.`,
  nameLong: `Use at most ${AIRCALL_LIMITS.nameMax} characters.`,
  apiIdRequired: 'Enter the API ID.',
  apiTokenRequired: 'Enter the API token.',
  credentialsTogether: 'Enter both the API ID and the API token.',
  credentialTooLong: 'This is too long for an Aircall API ID or token.',
  triggersEmpty: 'Choose at least one event, or pause the connection.',
  credentialsRefused: 'Aircall refused the API ID and token. Check them in Aircall and try again.',
  unreachable: 'Aircall did not answer. Try again in a minute.',
  rateLimited: 'Aircall asked Weir to slow down. Try again in a minute.',
  webhookFailed:
    'Weir could not create its webhook in Aircall. Check that the API key may manage webhooks and use Let Weir create it, or add the webhook in Aircall yourself.',
  webhookNeedsPublicUrl:
    'Aircall can only call a public https address, so events are not received on this Weir.',
  webhookTokenRequired: 'Paste the token Aircall shows for the webhook.',
  manualWebhookLeft:
    'The connection was removed. Delete the webhook you added for Weir in Aircall under Integrations, or Aircall keeps calling it.',
  alreadyConnected: 'This workspace already has an Aircall connection with that name.',
  prefixTaken: (prefix: string) =>
    `Contracts named ${prefix}.… already belong to another connection.`,
  contractTaken: (name: string) =>
    `A contract named ${name} already exists. Rename or deprecate it, then try again.`,
  /** Engine copy: what a failed call says on the step and to the agent (never Aircall's words). */
  unreadable: (name: string) =>
    `The credentials of ${name} can't be opened. Replace them in Developers > Integrations.`,
  refused: 'Aircall refused the values. Check the fields and try again.',
  missingCall: 'Aircall has no call with that ID.',
  missingTag: 'Aircall has no tag with that name or ID. Create it in the Aircall dashboard first.',
  tooManyNotes: 'Aircall keeps at most five notes per call, and this call has five.',
  callNotOngoing: 'Aircall shows insight cards only during a call. This call is not going on.',
  unavailable: 'Aircall did not answer. Try again in a minute.',
  invalidArgument: (field: string) => `${field} is missing or not valid.`,
} as const;

const nameSchema = z
  .string()
  .trim()
  .min(AIRCALL_LIMITS.nameMin, AIRCALL_COPY.nameShort)
  .max(AIRCALL_LIMITS.nameMax, AIRCALL_COPY.nameLong);
const credential = (required: string) =>
  z
    .string()
    .trim()
    .min(1, required)
    .max(AIRCALL_LIMITS.credentialMax, AIRCALL_COPY.credentialTooLong);
const triggersSchema = z
  .array(z.enum(AIRCALL_EVENTS))
  .min(1, AIRCALL_COPY.triggersEmpty)
  .max(AIRCALL_EVENTS.length)
  .transform((list) => AIRCALL_EVENTS.filter((e) => list.includes(e)));

/** How a connection's webhook is made (D-353). */
export const AIRCALL_WEBHOOK_SETUPS = ['weir', 'manual'] as const;
/**
 * `weir`: Weir created the webhook through the API. `manual`: the admin added it in Aircall and
 * pasted its token. `none`: no webhook yet (the admin will add one, or Weir could not create it).
 */
export type AircallWebhookSetup = (typeof AIRCALL_WEBHOOK_SETUPS)[number] | 'none';

export const createAircallConnectionSchema = z.strictObject({
  name: nameSchema,
  apiId: credential(AIRCALL_COPY.apiIdRequired),
  apiToken: credential(AIRCALL_COPY.apiTokenRequired),
  triggers: triggersSchema.default([...AIRCALL_EVENTS]),
  /** `weir` creates the webhook through the API; `manual` shows the address to add in Aircall. */
  webhook: z.enum(AIRCALL_WEBHOOK_SETUPS).default('weir'),
});
export type CreateAircallConnectionInput = z.input<typeof createAircallConnectionSchema>;

export const updateAircallConnectionSchema = z
  .strictObject({
    name: nameSchema.optional(),
    apiId: credential(AIRCALL_COPY.apiIdRequired).optional(),
    apiToken: credential(AIRCALL_COPY.apiTokenRequired).optional(),
    triggers: triggersSchema.optional(),
    status: z.enum(['active', 'paused']).optional(),
    /** Creates Weir's webhook in Aircall again (after it was deleted or turned off there). */
    resetWebhook: z.literal(true).optional(),
    /** The token of a webhook the admin added in Aircall; replaces Weir's webhook. */
    webhookToken: credential(AIRCALL_COPY.webhookTokenRequired).optional(),
  })
  .refine((v) => (v.apiId === undefined) === (v.apiToken === undefined), {
    message: AIRCALL_COPY.credentialsTogether,
    path: ['apiToken'],
  })
  .refine((v) => v.webhookToken === undefined || v.resetWebhook === undefined, {
    message: 'Choose one way to set up the webhook.',
    path: ['webhookToken'],
  });
export type UpdateAircallConnectionInput = z.input<typeof updateAircallConnectionSchema>;

export interface AircallActionView {
  action: AircallActionName;
  title: string;
  description: string;
  enabled: boolean;
  /** `<prefix>.<action>` once the action was turned on. */
  contractName: string | null;
  risk: ContractRisk;
  riskOverride: ContractRisk | null;
  requireApproval: boolean;
}

/** An Aircall connection as the console shows it: never the API token or the webhook token. */
export interface AircallConnectionView {
  id: string;
  name: string;
  /** The Aircall company's name, as read when connecting. */
  companyName: string | null;
  status: AircallStatus;
  triggers: AircallEventName[];
  /** Events can arrive: Weir's webhook, or one the admin added, has a token. */
  webhook: boolean;
  webhookSetup: AircallWebhookSetup;
  lastWebhookAt: string | null;
  lastError: string | null;
  actionPrefix: string | null;
  actions: AircallActionView[];
  createdAt: string;
}
