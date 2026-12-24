// Stripe (D-350): a workspace connects a Stripe account with a restricted API key. Weir creates
// its own webhook endpoint in the account, so Stripe's payment events become Weir events
// (`stripe.*`, source `channel`, the connection as the verified principal), and an admin can turn
// on built-in actions, each a connector contract `<prefix>.<action>` like a HubSpot CRM action
// (D-243): agents are granted it like any contract, flows call it with the `mcp` step, and the
// gateway, approval rules (D-170), ledger and budgets apply unchanged. There are no deletes.
//
// The key and the endpoint's signing secret are sealed by the vault and never appear in these
// views. Amounts are integers in the currency's smallest unit (pence for GBP), as Stripe sends
// them. Event data carries no card details; a customer's email address only where a flow needs it
// to reach the customer.

import { z } from 'zod';
import {
  type ContractField,
  type ContractJsonSchema,
  type ContractRisk,
  contractJsonSchema,
} from './contract';

export const STRIPE_LIMITS = {
  keyMax: 300,
  /** Metadata Stripe allows on one object (50 keys of 40 characters, values of 500). */
  metadataKeysMax: 50,
  metadataKeyMax: 40,
  metadataValueMax: 500,
  /** Characters of a description Weir sends (Stripe's product names allow more). */
  descriptionMax: 250,
  /** Largest single amount Weir sends: Stripe's own limit is 99,999,999 in most currencies. */
  amountMax: 99_999_999,
  /** Largest Stripe webhook body the api reads. */
  webhookBodyMaxBytes: 512 * 1024,
  /** Invoice payment terms Weir offers, in days. */
  daysUntilDueMin: 1,
  daysUntilDueMax: 90,
  daysUntilDueDefault: 7,
  /** How far a signed call's timestamp may be from now (Stripe's own libraries use 5 minutes). */
  signatureToleranceSeconds: 300,
} as const;

/**
 * The Stripe API version Weir speaks and asks for on its webhook endpoint, so event payloads keep
 * one shape whatever the account's default version is.
 */
export const STRIPE_API_VERSION = '2025-03-31.basil';

export const STRIPE_API_ORIGIN = 'https://api.stripe.com';

// ---------------------------------------------------------------------------------------------
// Events

/** Stripe's event types Weir subscribes to, and the Weir event each one becomes. */
export const STRIPE_EVENT_MAP = {
  'checkout.session.completed': 'stripe.checkout.completed',
  'payment_intent.succeeded': 'stripe.payment.succeeded',
  'payment_intent.payment_failed': 'stripe.payment.failed',
  'invoice.paid': 'stripe.invoice.paid',
  'invoice.overdue': 'stripe.invoice.overdue',
  'refund.created': 'stripe.refund.created',
  'charge.dispute.created': 'stripe.dispute.opened',
} as const;

export type StripeEventType = keyof typeof STRIPE_EVENT_MAP;
export type StripeWeirEvent = (typeof STRIPE_EVENT_MAP)[StripeEventType];

export const STRIPE_EVENT_TYPES = Object.keys(STRIPE_EVENT_MAP) as StripeEventType[];
export const STRIPE_WEIR_EVENTS = Object.values(STRIPE_EVENT_MAP) as StripeWeirEvent[];

export const isStripeEventType = (value: unknown): value is StripeEventType =>
  typeof value === 'string' && Object.hasOwn(STRIPE_EVENT_MAP, value);

export const isStripeWeirEvent = (value: unknown): value is StripeWeirEvent =>
  typeof value === 'string' && (STRIPE_WEIR_EVENTS as readonly string[]).includes(value);

/** Sentence case, as Developers > Integrations lists them. */
export const STRIPE_EVENT_LABELS: Readonly<Record<StripeWeirEvent, string>> = {
  'stripe.checkout.completed': 'Checkout completed',
  'stripe.payment.succeeded': 'Payment succeeded',
  'stripe.payment.failed': 'Payment failed',
  'stripe.invoice.paid': 'Invoice paid',
  'stripe.invoice.overdue': 'Invoice overdue',
  'stripe.refund.created': 'Refund created',
  'stripe.dispute.opened': 'Dispute opened',
};

/** The Stripe types to subscribe to for the chosen Weir events. */
export const stripeEventTypesFor = (events: readonly string[]): StripeEventType[] =>
  STRIPE_EVENT_TYPES.filter((type) => events.includes(STRIPE_EVENT_MAP[type]));

const id = z.string().max(255);
const optionalId = id.nullable();
const amount = z.number().int().min(0);
const currency = z.string().regex(/^[a-z]{3}$/);
const metadata = z.record(z.string().max(40), z.string().max(500));

const stripeEnvelope = z.object({
  /** Stripe's event ID (`evt_…`): the event's idempotency key. */
  eventId: id,
  /** Stripe's event type, such as `payment_intent.succeeded`. */
  type: z.string().max(100),
  /** False for events from test mode, so flows can leave them out. */
  livemode: z.boolean(),
  /** When Stripe created the event (UTC). */
  created: z.string(),
});

/** What each Weir event carries: `data.stripe` (the envelope) and the object's fields. */
export const stripeEventDataSchemas = {
  'stripe.checkout.completed': z.object({
    stripe: stripeEnvelope,
    sessionId: id,
    amount: amount.nullable(),
    currency: currency.nullable(),
    paymentStatus: z.string().max(40).nullable(),
    customerId: optionalId,
    customerEmail: z.string().max(320).nullable(),
    clientReferenceId: z.string().max(200).nullable(),
    paymentIntentId: optionalId,
    paymentLinkId: optionalId,
    invoiceId: optionalId,
    metadata,
  }),
  'stripe.payment.succeeded': z.object({
    stripe: stripeEnvelope,
    paymentIntentId: id,
    amount,
    amountReceived: amount.nullable(),
    currency,
    customerId: optionalId,
    description: z.string().max(1000).nullable(),
    invoiceId: optionalId,
    metadata,
  }),
  'stripe.payment.failed': z.object({
    stripe: stripeEnvelope,
    paymentIntentId: id,
    amount,
    currency,
    customerId: optionalId,
    description: z.string().max(1000).nullable(),
    /** Stripe's error code, such as `card_declined`; never its message or the card. */
    failureCode: z.string().max(100).nullable(),
    declineCode: z.string().max(100).nullable(),
    metadata,
  }),
  'stripe.invoice.paid': z.object({
    stripe: stripeEnvelope,
    invoiceId: id,
    number: z.string().max(100).nullable(),
    amountDue: amount,
    amountPaid: amount,
    amountRemaining: amount,
    currency,
    customerId: optionalId,
    customerEmail: z.string().max(320).nullable(),
    dueDate: z.string().nullable(),
    hostedInvoiceUrl: z.string().max(2000).nullable(),
    metadata,
  }),
  'stripe.invoice.overdue': z.object({
    stripe: stripeEnvelope,
    invoiceId: id,
    number: z.string().max(100).nullable(),
    amountDue: amount,
    amountPaid: amount,
    amountRemaining: amount,
    currency,
    customerId: optionalId,
    customerEmail: z.string().max(320).nullable(),
    dueDate: z.string().nullable(),
    hostedInvoiceUrl: z.string().max(2000).nullable(),
    metadata,
  }),
  'stripe.refund.created': z.object({
    stripe: stripeEnvelope,
    refundId: id,
    amount,
    currency,
    status: z.string().max(40).nullable(),
    reason: z.string().max(100).nullable(),
    paymentIntentId: optionalId,
    chargeId: optionalId,
    metadata,
  }),
  'stripe.dispute.opened': z.object({
    stripe: stripeEnvelope,
    disputeId: id,
    amount,
    currency,
    reason: z.string().max(100).nullable(),
    status: z.string().max(40).nullable(),
    chargeId: optionalId,
    paymentIntentId: optionalId,
    /** When evidence is due (UTC), if Stripe says. */
    evidenceDueBy: z.string().nullable(),
  }),
} as const satisfies Record<StripeWeirEvent, z.ZodType>;

export type StripeEventData<E extends StripeWeirEvent = StripeWeirEvent> = z.infer<
  (typeof stripeEventDataSchemas)[E]
>;

/** The event's source label, as the activity pages show it. */
export const stripeSourceLabel = (connectionName: string): string =>
  `Stripe · ${connectionName}`.slice(0, 200);

/** The idempotency basis' conversation part (D-130): one per connection's event stream. */
export const STRIPE_EVENT_STREAM = 'stripe-events';

/** Path of a connection's webhook endpoint on the api (one URL per connection, opaque ID). */
export const stripeWebhookPath = (connectionId: string): string =>
  `/v1/hooks/stripe/${connectionId}`;

// ---------------------------------------------------------------------------------------------
// Connections

export const STRIPE_CONNECTION_STATUSES = ['active', 'paused', 'failed'] as const;
export type StripeConnectionStatus = (typeof STRIPE_CONNECTION_STATUSES)[number];

export const STRIPE_MODES = ['test', 'live'] as const;
export type StripeMode = (typeof STRIPE_MODES)[number];

/** Restricted keys only (`rk_live_…`, `rk_test_…`): least privilege, and a secret key is refused. */
export const STRIPE_KEY_PATTERN = /^rk_(live|test)_[A-Za-z0-9]{10,250}$/;

/** The mode a key works in, read from its prefix. */
export const stripeModeOf = (key: string): StripeMode =>
  key.startsWith('rk_live_') ? 'live' : 'test';

export const STRIPE_COPY = {
  key: 'Paste a restricted key from Stripe. It starts with rk_live_ or rk_test_.',
  secretKey:
    'That is a secret key, which can do anything in your Stripe account. Create a restricted key with only the permissions Weir needs and paste that instead.',
  events: 'Choose at least one event.',
  notFound: 'Stripe connection not found.',
  keyRefused: 'Stripe refused the key. Check it was copied in full, or create a new one.',
  webhookPermission:
    'The key cannot create webhook endpoints. In Stripe, give the restricted key Write access to Webhook Endpoints, then try again.',
  urlRefused:
    'Stripe would not send events to this Weir. Webhook URLs must be public and use https.',
  unreachable: 'Stripe could not be reached. Try again in a minute.',
  rateLimited: 'Stripe asked Weir to slow down. Try again in a minute.',
  webhookSecret:
    'Paste the signing secret of the endpoint you added in Stripe. It starts with whsec_.',
  manualEndpointLeft:
    'The connection was removed. Delete the endpoint you added for Weir in Stripe under Developers > Webhooks, or Stripe keeps trying to send to it.',
  endpointNotRemoved:
    'The connection was removed, but Weir could not delete its webhook endpoint in Stripe. Delete the endpoint whose description starts with “Weir” in Stripe under Developers > Webhooks.',
  keyMode: (mode: StripeMode) =>
    mode === 'live'
      ? 'This connection uses a live key. Replace it with another live key.'
      : 'This connection uses a test key. Replace it with another test key.',
} as const;

export const stripeKeySchema = z
  .string()
  .trim()
  .max(STRIPE_LIMITS.keyMax, STRIPE_COPY.key)
  .superRefine((value, ctx) => {
    if (/^sk_(live|test)_/.test(value)) {
      ctx.addIssue({ code: 'custom', message: STRIPE_COPY.secretKey });
    } else if (!STRIPE_KEY_PATTERN.test(value)) {
      ctx.addIssue({ code: 'custom', message: STRIPE_COPY.key });
    }
  });

const stripeEventsSchema = z
  .array(z.enum(STRIPE_WEIR_EVENTS as [StripeWeirEvent, ...StripeWeirEvent[]]))
  .min(1, STRIPE_COPY.events)
  .max(STRIPE_WEIR_EVENTS.length)
  .transform((events) => [...new Set(events)]);

const nameSchema = z
  .string()
  .trim()
  .min(3, 'Names need at least 3 characters.')
  .max(100, 'Names can be at most 100 characters.');

/** How a connection's webhook endpoint is made (D-353). */
export const STRIPE_WEBHOOK_SETUPS = ['weir', 'manual'] as const;
/**
 * `weir`: Weir created the endpoint through the API. `manual`: the admin added it in Stripe and
 * pasted its signing secret. `none`: the admin chose to add it themselves and has not pasted the
 * secret yet, so no event is received.
 */
export type StripeWebhookSetup = (typeof STRIPE_WEBHOOK_SETUPS)[number] | 'none';

export const stripeWebhookSecretSchema = z
  .string()
  .trim()
  .regex(/^whsec_[A-Za-z0-9+/=_-]{8,250}$/, STRIPE_COPY.webhookSecret);

export const createStripeConnectionSchema = z.strictObject({
  name: nameSchema,
  key: stripeKeySchema,
  /** Every event is on for a new connection. */
  events: stripeEventsSchema.default([...STRIPE_WEIR_EVENTS]),
  /**
   * `weir` creates the endpoint (the key needs Webhook Endpoints write); `manual` saves the
   * connection without one and shows the address to add in Stripe.
   */
  webhook: z.enum(STRIPE_WEBHOOK_SETUPS).default('weir'),
});
export type CreateStripeConnectionInput = z.input<typeof createStripeConnectionSchema>;

export const updateStripeConnectionSchema = z
  .strictObject({
    name: nameSchema.optional(),
    /** A new key for the same mode (rotation). */
    key: stripeKeySchema.optional(),
    events: stripeEventsSchema.optional(),
    /** Paused: Stripe stops sending (the endpoint is disabled there); actions keep working. */
    status: z.enum(['active', 'paused']).optional(),
    /** The signing secret of an endpoint the admin added in Stripe; replaces Weir's endpoint. */
    webhookSecret: stripeWebhookSecretSchema.optional(),
    /** Weir creates its own endpoint again, replacing one the admin added. */
    createEndpoint: z.literal(true).optional(),
  })
  .refine((v) => v.webhookSecret === undefined || v.createEndpoint === undefined, {
    message: 'Choose one way to set up the webhook.',
    path: ['webhookSecret'],
  });
export type UpdateStripeConnectionInput = z.input<typeof updateStripeConnectionSchema>;

/** A built-in action of a connection, as Developers > Integrations shows it. */
export interface StripeActionView {
  name: StripeActionName;
  title: string;
  description: string;
  enabled: boolean;
  /** `<prefix>.<action>`, once the connection has a prefix. */
  contractName: string | null;
  contractId: string | null;
  /** The tier in force: the admin's override, else the action's own. */
  risk: ContractRisk;
  suggestedRisk: ContractRisk;
  riskOverride: ContractRisk | null;
  requireApproval: boolean;
  /** Restricted key permissions the action needs, as Stripe's dashboard names them. */
  permissions: string[];
}

export interface StripeConnectionView {
  id: string;
  name: string;
  mode: StripeMode;
  /** Stripe's account ID (`acct_…`) when the key may read it; else null. */
  accountId: string | null;
  /** The last four characters of the key, to tell keys apart. */
  keyHint: string;
  events: StripeWeirEvent[];
  status: StripeConnectionStatus;
  /** Weir's webhook endpoint in the account (`we_…`); null for one the admin added. */
  endpointId: string | null;
  webhookSetup: StripeWebhookSetup;
  lastEventAt: string | null;
  lastError: string | null;
  actionPrefix: string | null;
  actions: StripeActionView[];
  createdAt: string;
}

export const stripeKeyPurpose = (id: string): string => `stripe-key:${id}`;
export const stripeWebhookSecretPurpose = (id: string): string => `stripe-webhook:${id}`;

// ---------------------------------------------------------------------------------------------
// Actions

export const STRIPE_ACTIONS = [
  'find_customer',
  'get_payment',
  'create_payment_link',
  'create_invoice',
  'refund_payment',
] as const;
export type StripeActionName = (typeof STRIPE_ACTIONS)[number];

export const isStripeAction = (value: unknown): value is StripeActionName =>
  typeof value === 'string' && (STRIPE_ACTIONS as readonly string[]).includes(value);

/** Default prefix of a connection's action contracts; the next free one is `stripe_2`. */
export const STRIPE_ACTION_PREFIX = 'stripe';

export const STRIPE_REFUND_REASONS = ['duplicate', 'fraudulent', 'requested_by_customer'] as const;

/** Currencies Weir offers by default; any three-letter code Stripe supports is accepted. */
export const STRIPE_DEFAULT_CURRENCY = 'gbp';

export interface StripeActionDefinition {
  name: StripeActionName;
  /** Sentence case, as the builder palette and Integrations show it. */
  title: string;
  /** What the action does, for agents (the tool description) and the palette. */
  description: string;
  fields: ContractField[];
  risk: ContractRisk;
  /** Reads only: offered as read-only, run in test runs, and cached never. */
  readOnly: boolean;
  /** Restricted key permissions, as Stripe's dashboard names them. */
  permissions: string[];
  /** What a flow step reads from the step's output. */
  outputSchema: Record<string, unknown>;
}

const text = (name: string, description: string, required = false): ContractField => ({
  name,
  type: 'string',
  required,
  description,
});

const AMOUNT: ContractField = {
  name: 'amount',
  type: 'number',
  required: true,
  description:
    'The amount in the currency’s smallest unit, as a whole number: 12500 is £125.00 in GBP.',
};

const CURRENCY: ContractField = text(
  'currency',
  'Three-letter currency code, such as gbp, eur or usd. GBP when empty.',
);

const BOOKING_REFERENCE: ContractField = text(
  'bookingReference',
  'A booking reference to keep on the Stripe object (metadata booking_reference), so later events carry it.',
);

const METADATA: ContractField = {
  name: 'metadata',
  type: 'object',
  required: false,
  description: 'Other metadata to keep on the Stripe object, as text pairs (at most 50).',
};

const objectOutput = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object',
  properties,
  required,
});

export const STRIPE_ACTION_DEFINITIONS: Readonly<Record<StripeActionName, StripeActionDefinition>> =
  {
    find_customer: {
      name: 'find_customer',
      title: 'Find a customer',
      description:
        'Finds a Stripe customer by email address or customer ID (cus_…). Returns found: false when there is none. Changes nothing.',
      fields: [text('customer', 'The customer’s email address, or their Stripe ID (cus_…).', true)],
      risk: 'low',
      readOnly: true,
      permissions: ['Customers: Read'],
      outputSchema: objectOutput(
        {
          found: { type: 'boolean' },
          id: { type: 'string', description: 'The customer’s Stripe ID.' },
          email: { type: 'string' },
          name: { type: 'string' },
          created: { type: 'string', description: 'When the customer was created (UTC).' },
        },
        ['found'],
      ),
    },
    get_payment: {
      name: 'get_payment',
      title: 'Look up a payment',
      description:
        'Reads a Stripe payment by its ID: a payment intent (pi_…), a checkout session (cs_…) or an invoice (in_…). Returns its status, amounts and metadata. Changes nothing.',
      fields: [text('payment', 'The payment’s Stripe ID: pi_…, cs_… or in_….', true)],
      risk: 'low',
      readOnly: true,
      permissions: ['PaymentIntents: Read', 'Checkout Sessions: Read', 'Invoices: Read'],
      outputSchema: objectOutput(
        {
          id: { type: 'string' },
          kind: { type: 'string', description: 'payment_intent, checkout_session or invoice.' },
          status: { type: 'string' },
          amount: { type: 'number', description: 'In the currency’s smallest unit.' },
          amountPaid: { type: 'number' },
          amountRefunded: { type: 'number' },
          currency: { type: 'string' },
          customerId: { type: 'string' },
          paymentIntentId: { type: 'string' },
          metadata: { type: 'object' },
        },
        ['id', 'kind', 'status'],
      ),
    },
    create_payment_link: {
      name: 'create_payment_link',
      title: 'Create a payment link',
      description:
        'Creates a Stripe payment link for one amount and returns its URL to send to the customer. It does not send anything. A repeated call for the same flow step or agent call returns the link it already created.',
      fields: [
        AMOUNT,
        CURRENCY,
        text('description', 'What the payment is for, as the customer sees it on the page.', true),
        BOOKING_REFERENCE,
        METADATA,
      ],
      risk: 'low',
      readOnly: false,
      permissions: ['Products: Write', 'Prices: Write', 'Payment Links: Write'],
      outputSchema: objectOutput(
        {
          id: { type: 'string', description: 'The payment link’s Stripe ID (plink_…).' },
          url: { type: 'string', description: 'The page the customer pays on.' },
          amount: { type: 'number' },
          currency: { type: 'string' },
        },
        ['id', 'url'],
      ),
    },
    create_invoice: {
      name: 'create_invoice',
      title: 'Create and send an invoice',
      description:
        'Creates a Stripe invoice for one amount, for the customer with the email address (created when there is none), and has Stripe email it to them. A repeated call for the same flow step or agent call returns the invoice it already created.',
      fields: [
        { ...text('customerEmail', 'The customer’s email address.', true), format: 'email' },
        text('customerName', 'The customer’s name, used only when Weir creates the customer.'),
        AMOUNT,
        CURRENCY,
        text('description', 'What the invoice is for, as its line.', true),
        {
          name: 'daysUntilDue',
          type: 'number',
          required: false,
          description: `Days the customer has to pay, ${STRIPE_LIMITS.daysUntilDueMin} to ${STRIPE_LIMITS.daysUntilDueMax}. ${STRIPE_LIMITS.daysUntilDueDefault} when empty.`,
        },
        {
          name: 'send',
          type: 'boolean',
          required: false,
          description: 'Whether Stripe emails the invoice now. True when empty.',
        },
        BOOKING_REFERENCE,
        METADATA,
      ],
      risk: 'medium',
      readOnly: false,
      permissions: ['Customers: Write', 'Invoices: Write'],
      outputSchema: objectOutput(
        {
          id: { type: 'string', description: 'The invoice’s Stripe ID (in_…).' },
          number: { type: 'string' },
          status: { type: 'string' },
          url: { type: 'string', description: 'The invoice page the customer pays on.' },
          customerId: { type: 'string' },
          amountDue: { type: 'number' },
          currency: { type: 'string' },
          sent: { type: 'boolean' },
        },
        ['id', 'status'],
      ),
    },
    refund_payment: {
      name: 'refund_payment',
      title: 'Refund a payment',
      description:
        'Refunds a Stripe payment, in full or in part. Money goes back to the customer, so this is high risk and follows the workspace approval tier. A repeated call for the same flow step or agent call does not refund twice.',
      fields: [
        text(
          'payment',
          'The payment’s Stripe ID: a payment intent (pi_…) or a charge (ch_…).',
          true,
        ),
        {
          name: 'amount',
          type: 'number',
          required: false,
          description:
            'The amount to refund in the currency’s smallest unit. The whole remaining amount when empty.',
        },
        {
          name: 'reason',
          type: 'enum',
          required: false,
          description: 'Why the payment is refunded.',
          options: [...STRIPE_REFUND_REASONS],
        },
        BOOKING_REFERENCE,
      ],
      risk: 'high',
      readOnly: false,
      permissions: ['Refunds: Write'],
      outputSchema: objectOutput(
        {
          id: { type: 'string', description: 'The refund’s Stripe ID (re_…).' },
          status: { type: 'string' },
          amount: { type: 'number' },
          currency: { type: 'string' },
          paymentIntentId: { type: 'string' },
        },
        ['id', 'status'],
      ),
    },
  };

/** The permission Stripe needs on a restricted key for Weir to connect at all. */
export const STRIPE_CONNECT_PERMISSION = 'Webhook Endpoints: Write';

/** `<prefix>.<action>`: the action's contract name (an event name, FR-21). */
export const stripeActionContractName = (prefix: string, action: StripeActionName): string =>
  `${prefix}.${action}`;

/** The action's arguments as JSON Schema, for the builder's `mcp` step (`cfg.inputSchema`). */
export function stripeActionInputSchema(
  prefix: string,
  action: StripeActionName,
): ContractJsonSchema {
  return contractJsonSchema(
    stripeActionContractName(prefix, action),
    STRIPE_ACTION_DEFINITIONS[action].fields,
  );
}

export const STRIPE_ACTION_COPY = {
  notFound: 'Stripe action not found.',
  prefixTaken: (prefix: string) =>
    `Contracts named ${prefix}.… already belong to another connection.`,
  contractTaken: (name: string) =>
    `A contract named ${name} already exists. Rename or deprecate it, then try again.`,
  /** Engine copy: what a failed call says on the step and to the agent (never Stripe's words). */
  unreadable: (name: string) =>
    `The key of ${name} can't be opened. Replace it in Developers > Integrations.`,
  keyRefused: 'Stripe refused the connection’s key. Replace it in Developers > Integrations.',
  permissionMissing: (permissions: readonly string[]) =>
    `The Stripe key is missing a permission this action needs (${permissions.join(', ')}). Add it to the restricted key in Stripe and try again.`,
  refused: 'Stripe refused the values. Check the fields and try again.',
  missingRecord: 'Stripe has nothing with that ID.',
  alreadyRefunded: 'Stripe says the payment is already refunded in full.',
  idempotencyConflict:
    'Stripe already ran this call with other values. Start the step again with a new run.',
  unavailable: 'Stripe did not answer. Try again in a minute.',
  rateLimited: 'Stripe asked Weir to slow down. Try again in a minute.',
  invalidArgument: (field: string) => `${field} is missing or not valid.`,
} as const;

/** Change one action of a connection (Owner and Admin). */
export const updateStripeActionSchema = z.strictObject({
  enabled: z.boolean().optional(),
  /** The admin's tier; null puts the action's own back. */
  riskOverride: z.enum(['low', 'medium', 'high']).nullable().optional(),
  /** Agents' calls wait for a person instead of running. */
  requireApproval: z.boolean().optional(),
});
export type UpdateStripeActionInput = z.input<typeof updateStripeActionSchema>;
