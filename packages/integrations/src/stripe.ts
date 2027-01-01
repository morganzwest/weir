// Stripe (D-350): the webhook signature check, the mapping from Stripe events to Weir events, the
// calls that manage Weir's webhook endpoint in a connected account, and the built-in actions.
// No database: the core services and the engine open the key and the signing secret.
//
// Egress goes only to api.stripe.com, over https, without following redirects, with a time limit
// and a bounded answer. Errors carry Stripe's error type and code and the status, never Stripe's
// message, a header value or the key, so nothing personal reaches a log line through them.
//
// Every create sends an Idempotency-Key derived from the call's side-effect key without its
// attempt number (as D-243 does for HubSpot), so a retried step or a repeated agent call returns
// what the first attempt made instead of making a second payment link, invoice or refund.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  isStripeEventType,
  STRIPE_ACTION_COPY,
  STRIPE_ACTION_DEFINITIONS,
  STRIPE_API_ORIGIN,
  STRIPE_API_VERSION,
  STRIPE_DEFAULT_CURRENCY,
  STRIPE_EVENT_MAP,
  STRIPE_LIMITS,
  STRIPE_REFUND_REASONS,
  type StripeActionName,
  type StripeEventData,
  type StripeWeirEvent,
  stripeEventDataSchemas,
} from '@weir/schemas';
import type { CallOptions, FetchLike } from './http';

const MAX_RESPONSE_CHARS = 2 * 1024 * 1024;

// ---------------------------------------------------------------------------------------------
// Webhook signatures

export type StripeSignatureCheck = 'ok' | 'missing' | 'malformed' | 'expired' | 'mismatch';

/**
 * Checks Stripe's `Stripe-Signature` header (`t=<unix>,v1=<hex>[,v1=…]`): HMAC-SHA256 of
 * `<t>.<raw body>` with the endpoint's signing secret, any v1 matching, constant-time, and `t`
 * within the tolerance of now either way.
 */
export function verifyStripeSignature(input: {
  secret: string;
  header: string | undefined;
  body: Uint8Array;
  now: Date;
  toleranceSeconds?: number;
}): StripeSignatureCheck {
  const { header } = input;
  if (!header) return 'missing';
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const at = part.indexOf('=');
    if (at <= 0) continue;
    const key = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (key === 't' && /^\d{1,12}$/.test(value)) timestamp = Number(value);
    else if (key === 'v1' && /^[0-9a-f]{64}$/.test(value)) signatures.push(value);
  }
  if (timestamp === null || signatures.length === 0) return 'malformed';
  const tolerance = input.toleranceSeconds ?? STRIPE_LIMITS.signatureToleranceSeconds;
  if (Math.abs(input.now.getTime() / 1000 - timestamp) > tolerance) return 'expired';
  const expected = createHmac('sha256', input.secret)
    .update(`${timestamp}.`, 'utf8')
    .update(input.body)
    .digest();
  const match = signatures.some((given) => {
    const bytes = Buffer.from(given, 'hex');
    return bytes.length === expected.length && timingSafeEqual(bytes, expected);
  });
  return match ? 'ok' : 'mismatch';
}

/** Signs a body as Stripe does (tests and the console's "Send test event" only). */
export function stripeSignatureHeader(secret: string, body: string, unixSeconds: number): string {
  const signature = createHmac('sha256', secret).update(`${unixSeconds}.${body}`).digest('hex');
  return `t=${unixSeconds},v1=${signature}`;
}

// ---------------------------------------------------------------------------------------------
// Events

/** A Stripe event as Weir reads it: the envelope and the object, nothing else. */
export interface StripeEvent {
  id: string;
  type: string;
  livemode: boolean;
  /** Unix seconds. */
  created: number;
  object: Record<string, unknown>;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The parsed event, or null for a body that is not a Stripe event. */
export function parseStripeEvent(raw: Uint8Array): StripeEvent | null {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    return null;
  }
  const event = record(body);
  const object = record(record(event.data).object);
  if (
    event.object !== 'event' ||
    typeof event.id !== 'string' ||
    !/^evt_[A-Za-z0-9_]{1,250}$/.test(event.id) ||
    typeof event.type !== 'string' ||
    event.type.length > 100 ||
    typeof event.created !== 'number' ||
    Object.keys(object).length === 0
  ) {
    return null;
  }
  return {
    id: event.id,
    type: event.type,
    livemode: event.livemode === true,
    created: event.created,
    object,
  };
}

const str = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null;

/** An expandable field: an ID, or an expanded object with one. */
const idOf = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value.slice(0, 255) : str(record(value).id, 255);

const int = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

const currencyOf = (value: unknown): string | null =>
  typeof value === 'string' && /^[a-z]{3}$/i.test(value) ? value.toLowerCase() : null;

const iso = (unixSeconds: unknown): string | null =>
  typeof unixSeconds === 'number' && Number.isFinite(unixSeconds) && unixSeconds > 0
    ? new Date(unixSeconds * 1000).toISOString()
    : null;

/** Stripe metadata as string pairs within Stripe's own limits. */
function metadataOf(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(record(value))) {
    if (Object.keys(out).length >= STRIPE_LIMITS.metadataKeysMax) break;
    if (typeof item !== 'string' || key.length > STRIPE_LIMITS.metadataKeyMax) continue;
    out[key] = item.slice(0, STRIPE_LIMITS.metadataValueMax);
  }
  return out;
}

function invoiceFields(o: Record<string, unknown>) {
  return {
    invoiceId: idOf(o.id),
    number: str(o.number, 100),
    amountDue: int(o.amount_due),
    amountPaid: int(o.amount_paid),
    amountRemaining: int(o.amount_remaining),
    currency: currencyOf(o.currency),
    customerId: idOf(o.customer),
    customerEmail: str(o.customer_email, 320),
    dueDate: iso(o.due_date),
    hostedInvoiceUrl: str(o.hosted_invoice_url, 2000),
    metadata: metadataOf(o.metadata),
  };
}

/** The object's fields for each Weir event (validated by the event's schema afterwards). */
const FIELDS: Readonly<
  Record<StripeWeirEvent, (o: Record<string, unknown>) => Record<string, unknown>>
> = {
  'stripe.checkout.completed': (o) => ({
    sessionId: idOf(o.id),
    amount: int(o.amount_total),
    currency: currencyOf(o.currency),
    paymentStatus: str(o.payment_status, 40),
    customerId: idOf(o.customer),
    customerEmail: str(record(o.customer_details).email, 320) ?? str(o.customer_email, 320),
    clientReferenceId: str(o.client_reference_id, 200),
    paymentIntentId: idOf(o.payment_intent),
    paymentLinkId: idOf(o.payment_link),
    invoiceId: idOf(o.invoice),
    metadata: metadataOf(o.metadata),
  }),
  'stripe.payment.succeeded': (o) => ({
    paymentIntentId: idOf(o.id),
    amount: int(o.amount),
    amountReceived: int(o.amount_received),
    currency: currencyOf(o.currency),
    customerId: idOf(o.customer),
    description: str(o.description, 1000),
    invoiceId: idOf(o.invoice),
    metadata: metadataOf(o.metadata),
  }),
  'stripe.payment.failed': (o) => {
    const error = record(o.last_payment_error);
    return {
      paymentIntentId: idOf(o.id),
      amount: int(o.amount),
      currency: currencyOf(o.currency),
      customerId: idOf(o.customer),
      description: str(o.description, 1000),
      failureCode: str(error.code, 100),
      declineCode: str(error.decline_code, 100),
      metadata: metadataOf(o.metadata),
    };
  },
  'stripe.invoice.paid': invoiceFields,
  'stripe.invoice.overdue': invoiceFields,
  'stripe.refund.created': (o) => ({
    refundId: idOf(o.id),
    amount: int(o.amount),
    currency: currencyOf(o.currency),
    status: str(o.status, 40),
    reason: str(o.reason, 100),
    paymentIntentId: idOf(o.payment_intent),
    chargeId: idOf(o.charge),
    metadata: metadataOf(o.metadata),
  }),
  'stripe.dispute.opened': (o) => ({
    disputeId: idOf(o.id),
    amount: int(o.amount),
    currency: currencyOf(o.currency),
    reason: str(o.reason, 100),
    status: str(o.status, 40),
    chargeId: idOf(o.charge),
    paymentIntentId: idOf(o.payment_intent),
    evidenceDueBy: iso(record(o.evidence_details).due_by),
  }),
};

export type StripeEventMapping =
  /** A type Weir does not subscribe to (Stripe sends only those asked for, so rare). */
  | { kind: 'ignored' }
  /** A subscribed type whose object lacks a field Weir needs. */
  | { kind: 'unreadable'; name: StripeWeirEvent }
  | { kind: 'event'; name: StripeWeirEvent; data: StripeEventData };

/** The Weir event a Stripe event becomes. Pure; nothing personal is logged here or by callers. */
export function stripeEventToWeir(event: StripeEvent): StripeEventMapping {
  if (!isStripeEventType(event.type)) return { kind: 'ignored' };
  const name = STRIPE_EVENT_MAP[event.type];
  const data = {
    stripe: {
      eventId: event.id,
      type: event.type,
      livemode: event.livemode,
      created: iso(event.created) ?? new Date(0).toISOString(),
    },
    ...FIELDS[name](event.object),
  };
  const parsed = stripeEventDataSchemas[name].safeParse(data);
  if (!parsed.success) return { kind: 'unreadable', name };
  return { kind: 'event', name, data: parsed.data as StripeEventData };
}

// ---------------------------------------------------------------------------------------------
// HTTP

export type StripeErrorCode =
  | 'unauthorized'
  | 'permission'
  | 'not_found'
  | 'invalid_argument'
  | 'refused'
  | 'idempotency'
  | 'already_refunded'
  | 'rate_limited'
  | 'unavailable';

/** A failed Stripe call. The message is fixed copy; `retryable` says whether later can help. */
export class StripeError extends Error {
  override readonly name = 'StripeError';
  readonly code: StripeErrorCode;
  readonly status: number | null;
  /** Stripe's own error code (`resource_missing`, `url_invalid`, …), never its message. */
  readonly stripeCode: string | null;
  /** The request may have reached Stripe (a create may have happened). */
  readonly maybeApplied: boolean;

  constructor(
    code: StripeErrorCode,
    message: string,
    extra: {
      status?: number | null;
      stripeCode?: string | null;
      maybeApplied?: boolean;
      cause?: unknown;
    } = {},
  ) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause });
    this.code = code;
    this.status = extra.status ?? null;
    this.stripeCode = extra.stripeCode ?? null;
    this.maybeApplied = extra.maybeApplied ?? false;
  }

  get retryable(): boolean {
    return this.code === 'rate_limited' || this.code === 'unavailable';
  }
}

export interface StripeOptions extends CallOptions {
  /** Tests only: a fake Stripe. Production always calls api.stripe.com. */
  baseUrl?: string;
}

type FormValue = string | number | boolean | null | undefined | FormObject | FormValue[];
interface FormObject {
  [key: string]: FormValue;
}

/** Stripe's form encoding: `a[b][0]=c`. Null and undefined are left out. */
export function stripeForm(body: FormObject): string {
  const pairs: [string, string][] = [];
  const walk = (prefix: string, value: FormValue) => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) walk(`${prefix}[${index}]`, item);
    } else if (typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) walk(`${prefix}[${key}]`, item);
    } else {
      pairs.push([prefix, String(value)]);
    }
  };
  for (const [key, value] of Object.entries(body)) walk(key, value);
  return new URLSearchParams(pairs).toString();
}

interface StripeRequest {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  query?: Record<string, string>;
  form?: FormObject;
  idempotencyKey?: string;
}

function errorOf(status: number, body: unknown, write: boolean): StripeError {
  const error = record(record(body).error);
  const type = str(error.type, 100);
  const stripeCode = str(error.code, 100);
  const extra = { status, stripeCode };
  if (status === 401) return new StripeError('unauthorized', STRIPE_ACTION_COPY.keyRefused, extra);
  if (status === 403) {
    return new StripeError('permission', STRIPE_ACTION_COPY.permissionMissing([]), extra);
  }
  if (status === 404) return new StripeError('not_found', STRIPE_ACTION_COPY.missingRecord, extra);
  if (status === 429) return new StripeError('rate_limited', STRIPE_ACTION_COPY.rateLimited, extra);
  if (status >= 500) {
    return new StripeError('unavailable', STRIPE_ACTION_COPY.unavailable, {
      ...extra,
      maybeApplied: write,
    });
  }
  if (type === 'idempotency_error') {
    return new StripeError('idempotency', STRIPE_ACTION_COPY.idempotencyConflict, extra);
  }
  if (stripeCode === 'charge_already_refunded') {
    return new StripeError('already_refunded', STRIPE_ACTION_COPY.alreadyRefunded, extra);
  }
  if (stripeCode === 'resource_missing') {
    return new StripeError('not_found', STRIPE_ACTION_COPY.missingRecord, extra);
  }
  return new StripeError('refused', STRIPE_ACTION_COPY.refused, extra);
}

/** One call to Stripe with the key; returns the parsed JSON object. */
export async function stripeCall(
  key: string,
  request: StripeRequest,
  options: StripeOptions = {},
): Promise<Record<string, unknown>> {
  const doFetch = options.fetch ?? (globalThis.fetch as FetchLike);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const base = options.baseUrl ?? STRIPE_API_ORIGIN;
  const query = request.query ? `?${new URLSearchParams(request.query).toString()}` : '';
  const write = request.method !== 'GET';
  const body = request.form ? stripeForm(request.form) : undefined;
  let response: Response;
  try {
    response = await doFetch(`${base}${request.path}${query}`, {
      method: request.method,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${key}`,
        'stripe-version': STRIPE_API_VERSION,
        ...(body !== undefined ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...(request.idempotencyKey ? { 'idempotency-key': request.idempotencyKey } : {}),
      },
      ...(body !== undefined ? { body } : {}),
      redirect: 'manual',
      signal,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new StripeError('unavailable', STRIPE_ACTION_COPY.unavailable, {
      maybeApplied: write,
      cause: error,
    });
  }
  const text = (await response.text().catch(() => '')).slice(0, MAX_RESPONSE_CHARS);
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (response.status >= 300) {
    if (response.status < 400) {
      // A redirect is never followed.
      throw new StripeError('refused', STRIPE_ACTION_COPY.refused, { status: response.status });
    }
    throw errorOf(response.status, parsed, write);
  }
  return record(parsed);
}

// ---------------------------------------------------------------------------------------------
// Connecting: the account and Weir's webhook endpoint

export interface StripeAccountInfo {
  /** `acct_…`, or null when the key may not read the account (restricted keys often cannot). */
  accountId: string | null;
}

/**
 * Checks the key with the one permission Weir always needs (listing webhook endpoints, which
 * Write on Webhook Endpoints allows) and reads the account ID when the key may.
 */
export async function inspectStripeKey(
  key: string,
  options: StripeOptions = {},
): Promise<StripeAccountInfo> {
  await stripeCall(
    key,
    { method: 'GET', path: '/v1/webhook_endpoints', query: { limit: '1' } },
    options,
  );
  try {
    const account = await stripeCall(key, { method: 'GET', path: '/v1/account' }, options);
    const id = str(account.id, 255);
    return { accountId: id && /^acct_[A-Za-z0-9]+$/.test(id) ? id : null };
  } catch (error) {
    if (
      error instanceof StripeError &&
      (error.code === 'permission' || error.code === 'not_found')
    ) {
      return { accountId: null };
    }
    throw error;
  }
}

export interface StripeEndpoint {
  id: string;
  /** The signing secret (`whsec_…`): only Stripe's answer to a create carries it. */
  secret: string;
}

export async function createStripeWebhookEndpoint(
  key: string,
  input: {
    url: string;
    eventTypes: readonly string[];
    description: string;
    connectionId: string;
    idempotencyKey: string;
  },
  options: StripeOptions = {},
): Promise<StripeEndpoint> {
  const body = await stripeCall(
    key,
    {
      method: 'POST',
      path: '/v1/webhook_endpoints',
      form: {
        url: input.url,
        enabled_events: [...input.eventTypes],
        api_version: STRIPE_API_VERSION,
        description: input.description.slice(0, 200),
        metadata: { weir_connection: input.connectionId },
      },
      idempotencyKey: input.idempotencyKey,
    },
    options,
  );
  const id = str(body.id, 255);
  const secret = str(body.secret, 500);
  if (!id || !secret || !/^we_/.test(id) || !/^whsec_/.test(secret)) {
    throw new StripeError('refused', STRIPE_ACTION_COPY.refused);
  }
  return { id, secret };
}

export async function updateStripeWebhookEndpoint(
  key: string,
  endpointId: string,
  change: { eventTypes?: readonly string[]; disabled?: boolean },
  options: StripeOptions = {},
): Promise<void> {
  await stripeCall(
    key,
    {
      method: 'POST',
      path: `/v1/webhook_endpoints/${encodeURIComponent(endpointId)}`,
      form: {
        ...(change.eventTypes ? { enabled_events: [...change.eventTypes] } : {}),
        ...(change.disabled !== undefined ? { disabled: change.disabled } : {}),
      },
    },
    options,
  );
}

/** Deletes Weir's endpoint; an endpoint already gone counts as deleted. */
export async function deleteStripeWebhookEndpoint(
  key: string,
  endpointId: string,
  options: StripeOptions = {},
): Promise<void> {
  try {
    await stripeCall(
      key,
      { method: 'DELETE', path: `/v1/webhook_endpoints/${encodeURIComponent(endpointId)}` },
      options,
    );
  } catch (error) {
    if (error instanceof StripeError && error.code === 'not_found') return;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Actions

export interface StripeActionContext {
  /** The call's side-effect key (`runId:nodeId:firstAttempt`, or an agent turn's key). */
  idempotencyKey: string;
}

/**
 * The key that names one call across its retries: a flow step's key without its attempt, so a
 * retry of a create that reached Stripe gets the first attempt's answer back from Stripe.
 */
export function stripeCallRef(idempotencyKey: string, action: StripeActionName): string {
  const base = /^run_[0-9a-z]+:[^:]+:\d+$/.test(idempotencyKey)
    ? idempotencyKey.replace(/:\d+$/, '')
    : idempotencyKey;
  return createHash('sha256').update(`${action}\n${base}`).digest('hex').slice(0, 48);
}

const invalid = (field: string) =>
  new StripeError('invalid_argument', STRIPE_ACTION_COPY.invalidArgument(field));

function requiredText(args: Record<string, unknown>, field: string, max: number): string {
  const value = args[field];
  if (typeof value !== 'string' || value.trim() === '' || value.trim().length > max) {
    throw invalid(field);
  }
  return value.trim();
}

function optionalText(args: Record<string, unknown>, field: string, max: number): string | null {
  const value = args[field];
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.trim().length > max) throw invalid(field);
  return value.trim() || null;
}

function amountOf(args: Record<string, unknown>, field: string, required: boolean): number | null {
  const value = args[field];
  if ((value === undefined || value === null || value === '') && !required) return null;
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > STRIPE_LIMITS.amountMax) {
    throw invalid(field);
  }
  return n;
}

function currencyArg(args: Record<string, unknown>): string {
  const value = args.currency;
  if (value === undefined || value === null || value === '') return STRIPE_DEFAULT_CURRENCY;
  if (typeof value !== 'string' || !/^[a-z]{3}$/i.test(value.trim())) throw invalid('currency');
  return value.trim().toLowerCase();
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

/** The call's metadata: the caller's pairs, the booking reference and Weir's call ref. */
function metadataArg(args: Record<string, unknown>, ref: string): Record<string, string> {
  const out: Record<string, string> = {};
  const given = args.metadata;
  if (given !== undefined && given !== null) {
    if (typeof given !== 'object' || Array.isArray(given)) throw invalid('metadata');
    const entries = Object.entries(given as Record<string, unknown>);
    if (entries.length > STRIPE_LIMITS.metadataKeysMax - 2) throw invalid('metadata');
    for (const [key, value] of entries) {
      const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
      if (
        typeof text !== 'string' ||
        key.length === 0 ||
        key.length > STRIPE_LIMITS.metadataKeyMax ||
        text.length > STRIPE_LIMITS.metadataValueMax ||
        key.startsWith('weir_')
      ) {
        throw invalid('metadata');
      }
      out[key] = text;
    }
  }
  const booking = optionalText(args, 'bookingReference', STRIPE_LIMITS.metadataValueMax);
  if (booking) out.booking_reference = booking;
  out.weir_ref = ref;
  return out;
}

const output = (value: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null && v !== undefined));

async function findCustomer(
  key: string,
  args: Record<string, unknown>,
  options: StripeOptions,
): Promise<Record<string, unknown>> {
  const customer = requiredText(args, 'customer', 320);
  let found: Record<string, unknown> | null = null;
  if (/^cus_[A-Za-z0-9]+$/.test(customer)) {
    try {
      const body = await stripeCall(
        key,
        { method: 'GET', path: `/v1/customers/${customer}` },
        options,
      );
      found = body.deleted === true ? null : body;
    } catch (error) {
      if (!(error instanceof StripeError && error.code === 'not_found')) throw error;
    }
  } else if (EMAIL.test(customer)) {
    const list = await stripeCall(
      key,
      { method: 'GET', path: '/v1/customers', query: { email: customer, limit: '1' } },
      options,
    );
    const [first] = Array.isArray(list.data) ? list.data : [];
    found = first ? record(first) : null;
  } else {
    throw invalid('customer');
  }
  if (!found) return { found: false };
  return output({
    found: true,
    id: idOf(found.id),
    email: str(found.email, 320),
    name: str(found.name, 200),
    created: iso(found.created),
  });
}

async function getPayment(
  key: string,
  args: Record<string, unknown>,
  options: StripeOptions,
): Promise<Record<string, unknown>> {
  const payment = requiredText(args, 'payment', 255);
  if (/^pi_[A-Za-z0-9]+$/.test(payment)) {
    const pi = await stripeCall(
      key,
      {
        method: 'GET',
        path: `/v1/payment_intents/${payment}`,
        query: { 'expand[]': 'latest_charge' },
      },
      options,
    );
    const charge = record(pi.latest_charge);
    return output({
      id: idOf(pi.id),
      kind: 'payment_intent',
      status: str(pi.status, 40),
      amount: int(pi.amount),
      amountPaid: int(pi.amount_received),
      amountRefunded: int(charge.amount_refunded),
      currency: currencyOf(pi.currency),
      customerId: idOf(pi.customer),
      paymentIntentId: idOf(pi.id),
      metadata: metadataOf(pi.metadata),
    });
  }
  if (/^cs_[A-Za-z0-9_]+$/.test(payment)) {
    const session = await stripeCall(
      key,
      { method: 'GET', path: `/v1/checkout/sessions/${payment}` },
      options,
    );
    return output({
      id: idOf(session.id),
      kind: 'checkout_session',
      status: str(session.payment_status, 40) ?? str(session.status, 40),
      amount: int(session.amount_total),
      currency: currencyOf(session.currency),
      customerId: idOf(session.customer),
      paymentIntentId: idOf(session.payment_intent),
      metadata: metadataOf(session.metadata),
    });
  }
  if (/^in_[A-Za-z0-9]+$/.test(payment)) {
    const invoice = await stripeCall(
      key,
      { method: 'GET', path: `/v1/invoices/${payment}` },
      options,
    );
    return output({
      id: idOf(invoice.id),
      kind: 'invoice',
      status: str(invoice.status, 40),
      amount: int(invoice.amount_due),
      amountPaid: int(invoice.amount_paid),
      currency: currencyOf(invoice.currency),
      customerId: idOf(invoice.customer),
      metadata: metadataOf(invoice.metadata),
    });
  }
  throw invalid('payment');
}

async function createPaymentLink(
  key: string,
  args: Record<string, unknown>,
  ref: string,
  options: StripeOptions,
): Promise<Record<string, unknown>> {
  const amount = amountOf(args, 'amount', true) as number;
  const currency = currencyArg(args);
  const description = requiredText(args, 'description', STRIPE_LIMITS.descriptionMax);
  const metadata = metadataArg(args, ref);
  const price = await stripeCall(
    key,
    {
      method: 'POST',
      path: '/v1/prices',
      form: { currency, unit_amount: amount, product_data: { name: description }, metadata },
      idempotencyKey: `weir-${ref}-price`,
    },
    options,
  );
  const priceId = idOf(price.id);
  if (!priceId) throw new StripeError('refused', STRIPE_ACTION_COPY.refused);
  const link = await stripeCall(
    key,
    {
      method: 'POST',
      path: '/v1/payment_links',
      form: { line_items: [{ price: priceId, quantity: 1 }], metadata },
      idempotencyKey: `weir-${ref}-link`,
    },
    options,
  );
  const url = str(link.url, 2000);
  const id = idOf(link.id);
  if (!id || !url) throw new StripeError('refused', STRIPE_ACTION_COPY.refused);
  return { id, url, amount, currency };
}

async function createInvoice(
  key: string,
  args: Record<string, unknown>,
  ref: string,
  options: StripeOptions,
): Promise<Record<string, unknown>> {
  const email = requiredText(args, 'customerEmail', 320);
  if (!EMAIL.test(email)) throw invalid('customerEmail');
  const name = optionalText(args, 'customerName', 200);
  const amount = amountOf(args, 'amount', true) as number;
  const currency = currencyArg(args);
  const description = requiredText(args, 'description', STRIPE_LIMITS.descriptionMax);
  const daysValue = args.daysUntilDue ?? STRIPE_LIMITS.daysUntilDueDefault;
  const days = typeof daysValue === 'string' ? Number(daysValue) : daysValue;
  if (
    typeof days !== 'number' ||
    !Number.isInteger(days) ||
    days < STRIPE_LIMITS.daysUntilDueMin ||
    days > STRIPE_LIMITS.daysUntilDueMax
  ) {
    throw invalid('daysUntilDue');
  }
  if (args.send !== undefined && args.send !== null && typeof args.send !== 'boolean') {
    throw invalid('send');
  }
  const send = args.send !== false;
  const metadata = metadataArg(args, ref);

  const list = await stripeCall(
    key,
    { method: 'GET', path: '/v1/customers', query: { email, limit: '1' } },
    options,
  );
  const [existing] = Array.isArray(list.data) ? list.data : [];
  let customerId = existing ? idOf(record(existing).id) : null;
  if (!customerId) {
    const created = await stripeCall(
      key,
      {
        method: 'POST',
        path: '/v1/customers',
        form: { email, ...(name ? { name } : {}), metadata: { weir_ref: ref } },
        idempotencyKey: `weir-${ref}-customer`,
      },
      options,
    );
    customerId = idOf(created.id);
  }
  if (!customerId) throw new StripeError('refused', STRIPE_ACTION_COPY.refused);

  const invoice = await stripeCall(
    key,
    {
      method: 'POST',
      path: '/v1/invoices',
      form: {
        customer: customerId,
        currency,
        collection_method: 'send_invoice',
        days_until_due: days,
        auto_advance: false,
        pending_invoice_items_behavior: 'exclude',
        metadata,
      },
      idempotencyKey: `weir-${ref}-invoice`,
    },
    options,
  );
  const invoiceId = idOf(invoice.id);
  if (!invoiceId) throw new StripeError('refused', STRIPE_ACTION_COPY.refused);
  await stripeCall(
    key,
    {
      method: 'POST',
      path: '/v1/invoiceitems',
      form: { customer: customerId, invoice: invoiceId, amount, currency, description },
      idempotencyKey: `weir-${ref}-item`,
    },
    options,
  );
  let final = await stripeCall(
    key,
    {
      method: 'POST',
      path: `/v1/invoices/${invoiceId}/finalize`,
      idempotencyKey: `weir-${ref}-finalize`,
    },
    options,
  );
  if (send) {
    final = await stripeCall(
      key,
      {
        method: 'POST',
        path: `/v1/invoices/${invoiceId}/send`,
        idempotencyKey: `weir-${ref}-send`,
      },
      options,
    );
  }
  return output({
    id: invoiceId,
    number: str(final.number, 100),
    status: str(final.status, 40) ?? 'open',
    url: str(final.hosted_invoice_url, 2000),
    customerId,
    amountDue: int(final.amount_due),
    currency: currencyOf(final.currency) ?? currency,
    sent: send,
  });
}

async function refundPayment(
  key: string,
  args: Record<string, unknown>,
  ref: string,
  options: StripeOptions,
): Promise<Record<string, unknown>> {
  const payment = requiredText(args, 'payment', 255);
  const target = /^pi_[A-Za-z0-9]+$/.test(payment)
    ? { payment_intent: payment }
    : /^ch_[A-Za-z0-9]+$/.test(payment)
      ? { charge: payment }
      : null;
  if (!target) throw invalid('payment');
  const amount = amountOf(args, 'amount', false);
  const reason = args.reason;
  if (
    reason !== undefined &&
    reason !== null &&
    reason !== '' &&
    !(STRIPE_REFUND_REASONS as readonly unknown[]).includes(reason)
  ) {
    throw invalid('reason');
  }
  const booking = optionalText(args, 'bookingReference', STRIPE_LIMITS.metadataValueMax);
  const refund = await stripeCall(
    key,
    {
      method: 'POST',
      path: '/v1/refunds',
      form: {
        ...target,
        ...(amount ? { amount } : {}),
        ...(typeof reason === 'string' && reason ? { reason } : {}),
        metadata: { weir_ref: ref, ...(booking ? { booking_reference: booking } : {}) },
      },
      idempotencyKey: `weir-${ref}-refund`,
    },
    options,
  );
  const id = idOf(refund.id);
  if (!id) throw new StripeError('refused', STRIPE_ACTION_COPY.refused);
  return output({
    id,
    status: str(refund.status, 40) ?? 'pending',
    amount: int(refund.amount),
    currency: currencyOf(refund.currency),
    paymentIntentId: idOf(refund.payment_intent),
  });
}

/**
 * Runs one built-in action with the connection's key. A 403 names the permissions the action
 * needs (Stripe does not say which one is missing in a form Weir can rely on).
 */
export async function runStripeAction(
  key: string,
  action: StripeActionName,
  args: Record<string, unknown>,
  ctx: StripeActionContext,
  options: StripeOptions = {},
): Promise<Record<string, unknown>> {
  const ref = stripeCallRef(ctx.idempotencyKey, action);
  try {
    switch (action) {
      case 'find_customer':
        return await findCustomer(key, args, options);
      case 'get_payment':
        return await getPayment(key, args, options);
      case 'create_payment_link':
        return await createPaymentLink(key, args, ref, options);
      case 'create_invoice':
        return await createInvoice(key, args, ref, options);
      case 'refund_payment':
        return await refundPayment(key, args, ref, options);
    }
  } catch (error) {
    if (error instanceof StripeError && error.code === 'permission') {
      throw new StripeError(
        'permission',
        STRIPE_ACTION_COPY.permissionMissing(STRIPE_ACTION_DEFINITIONS[action].permissions),
        { status: error.status, stripeCode: error.stripeCode, cause: error },
      );
    }
    throw error;
  }
}
