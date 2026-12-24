// HubSpot webhooks (D-238): checking a call's v3 signature and reading which threads and tickets it
// names. Pure: the api reads the raw body and headers, core opens the app secret and queues the
// work, and the engine reads the threads and tickets through the poller's code path.
//
// HubSpot signs `method + uri + body + timestamp` with HMAC-SHA256 and the app's client secret,
// base64 in `X-HubSpot-Signature-v3`, with the time in milliseconds in
// `X-HubSpot-Request-Timestamp`. A call older (or newer) than five minutes is refused, and the
// comparison is constant-time.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { HUBSPOT_WEBHOOK_SUBSCRIPTIONS, INTEGRATION_LIMITS } from '@weir/schemas';

/** How far a call's timestamp may be from now. */
export const HUBSPOT_SIGNATURE_TOLERANCE_MS = 5 * 60_000;

/** Characters HubSpot decodes in the URI before signing it. */
const DECODED: Readonly<Record<string, string>> = {
  '%3A': ':',
  '%2F': '/',
  '%3F': '?',
  '%40': '@',
  '%21': '!',
  '%24': '$',
  '%27': "'",
  '%28': '(',
  '%29': ')',
  '%2A': '*',
  '%2C': ',',
  '%3B': ';',
};

/** The URI as HubSpot signs it: those characters decoded, everything else as sent. */
export function hubspotSignedUri(uri: string): string {
  return uri.replace(
    /%(3A|2F|3F|40|21|24|27|28|29|2A|2C|3B)/gi,
    (match) => DECODED[match.toUpperCase()] ?? match,
  );
}

/** The v3 signature of a call: base64 HMAC-SHA256 of method, URI, body and timestamp. */
export function hubspotSignatureV3(
  secret: string,
  method: string,
  uri: string,
  body: Uint8Array,
  timestamp: string,
): string {
  return createHmac('sha256', secret)
    .update(`${method.toUpperCase()}${hubspotSignedUri(uri)}`, 'utf8')
    .update(body)
    .update(timestamp, 'utf8')
    .digest('base64');
}

export type HubspotSignatureCheck = 'ok' | 'missing' | 'expired' | 'mismatch';

const sameBase64 = (expected: string, given: string): boolean => {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(given, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * Checks a call. `uris` are the URLs the call may have been addressed to (the api is reached
 * through more than one public host); one match is enough.
 */
export function verifyHubspotSignature(input: {
  secret: string;
  method: string;
  uris: readonly string[];
  body: Uint8Array;
  signature: string | undefined;
  timestamp: string | undefined;
  now: Date;
}): HubspotSignatureCheck {
  const { signature, timestamp } = input;
  if (!signature || !timestamp || !/^\d{10,16}$/.test(timestamp)) return 'missing';
  if (Math.abs(input.now.getTime() - Number(timestamp)) > HUBSPOT_SIGNATURE_TOLERANCE_MS) {
    return 'expired';
  }
  const given = signature.trim();
  let match = false;
  for (const uri of new Set(input.uris)) {
    // Every candidate is compared, so the time taken does not say which one matched.
    const expected = hubspotSignatureV3(input.secret, input.method, uri, input.body, timestamp);
    if (sameBase64(expected, given)) match = true;
  }
  return match ? 'ok' : 'mismatch';
}

/**
 * The v2 signature (D-313): hex SHA-256 of client secret, method, URI and body, in
 * `X-HubSpot-Signature` with `X-HubSpot-Signature-Version: v2`. It has no timestamp, so it is
 * accepted only where a replay is harmless: the workflow action (idempotent by callback ID) and
 * its options list (read only).
 */
export function hubspotSignatureV2(
  secret: string,
  method: string,
  uri: string,
  body: Uint8Array,
): string {
  return createHash('sha256')
    .update(`${secret}${method.toUpperCase()}${uri}`, 'utf8')
    .update(body)
    .digest('hex');
}

/** The signature headers of a call, as the api read them. */
export interface HubspotSignatureHeaders {
  /** `X-HubSpot-Signature-v3`. */
  v3: string | undefined;
  /** `X-HubSpot-Request-Timestamp`. */
  timestamp: string | undefined;
  /** `X-HubSpot-Signature` (v1 or v2). */
  legacy: string | undefined;
  /** `X-HubSpot-Signature-Version`. */
  version: string | undefined;
}

/**
 * Checks a call signed by Weir's HubSpot app (D-313): v3 when it carries a v3 signature; v2 only
 * when `allowV2` and the call says v2. Every candidate URI is compared in constant time.
 */
export function verifyHubspotAppRequest(input: {
  secret: string;
  method: string;
  uris: readonly string[];
  body: Uint8Array;
  headers: HubspotSignatureHeaders;
  allowV2: boolean;
  now: Date;
}): HubspotSignatureCheck {
  const { headers } = input;
  if (headers.v3) {
    return verifyHubspotSignature({
      secret: input.secret,
      method: input.method,
      uris: input.uris,
      body: input.body,
      signature: headers.v3,
      timestamp: headers.timestamp,
      now: input.now,
    });
  }
  if (!input.allowV2 || headers.version?.trim().toLowerCase() !== 'v2' || !headers.legacy) {
    return 'missing';
  }
  const given = headers.legacy.trim().toLowerCase();
  let match = false;
  for (const uri of new Set(input.uris)) {
    const expected = hubspotSignatureV2(input.secret, input.method, uri, input.body);
    if (sameBase64(expected, given)) match = true;
  }
  return match ? 'ok' : 'mismatch';
}

/** One event of a webhook call, as Weir reads it. */
export interface HubspotWebhookEvent {
  subscriptionType: string;
  portalId: string | null;
  objectId: string | null;
  /** `conversation.newMessage` only: MESSAGE, COMMENT or WELCOME_MESSAGE. */
  messageType: string | null;
  /** D-313: `object.*` events of the developer platform name the object type (`0-5` tickets). */
  objectTypeId?: string | null;
}

/** HubSpot's object type ID of tickets, in the developer platform's `object.creation` events. */
const TICKET_OBJECT_TYPE_ID = '0-5';

const idText = (value: unknown): string | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? String(value)
    : typeof value === 'string' && /^\d{1,30}$/.test(value)
      ? value
      : null;

/** The events of a call's body (a JSON array); null when it is not one. */
export function parseHubspotWebhookEvents(raw: Uint8Array): HubspotWebhookEvent[] | null {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    return null;
  }
  if (!Array.isArray(body)) return null;
  return body.slice(0, INTEGRATION_LIMITS.webhookEventsMax).flatMap((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return [];
    const event = row as Record<string, unknown>;
    if (typeof event.subscriptionType !== 'string') return [];
    return [
      {
        subscriptionType: event.subscriptionType.slice(0, 100),
        portalId: idText(event.portalId),
        objectId: idText(event.objectId),
        messageType: typeof event.messageType === 'string' ? event.messageType : null,
        objectTypeId:
          typeof event.objectTypeId === 'string' ? event.objectTypeId.slice(0, 20) : null,
      },
    ];
  });
}

/**
 * What a call asks Weir to read (D-238): threads with a new guest-facing message and new tickets of
 * this portal, each once. Other portals' events, comments, welcome messages and other
 * subscriptions are ignored.
 */
export function hubspotWebhookWork(
  events: readonly HubspotWebhookEvent[],
  portalId: string,
): { threadIds: string[]; ticketIds: string[] } {
  const [newMessage, ticketCreation] = HUBSPOT_WEBHOOK_SUBSCRIPTIONS;
  const threadIds = new Set<string>();
  const ticketIds = new Set<string>();
  for (const event of events) {
    if (event.portalId !== portalId || !event.objectId) continue;
    if (
      event.subscriptionType === newMessage &&
      (event.messageType === null || event.messageType === 'MESSAGE')
    ) {
      threadIds.add(event.objectId);
    } else if (
      event.subscriptionType === ticketCreation ||
      // D-313: the app's webhooks subscribe to `object.creation` of tickets.
      (event.subscriptionType === 'object.creation' && event.objectTypeId === TICKET_OBJECT_TYPE_ID)
    ) {
      ticketIds.add(event.objectId);
    }
  }
  return { threadIds: [...threadIds], ticketIds: [...ticketIds] };
}

/**
 * D-313: what an app-level call asks Weir to read, per HubSpot account. Events for every account
 * that installed Weir's app arrive at one URL; each account's work is then handed to that
 * account's connections.
 */
export function hubspotAppWebhookWork(
  events: readonly HubspotWebhookEvent[],
): Map<string, { threadIds: string[]; ticketIds: string[] }> {
  const portals = new Set<string>();
  for (const event of events) if (event.portalId) portals.add(event.portalId);
  const work = new Map<string, { threadIds: string[]; ticketIds: string[] }>();
  for (const portalId of portals) {
    const found = hubspotWebhookWork(events, portalId);
    if (found.threadIds.length + found.ticketIds.length > 0) work.set(portalId, found);
  }
  return work;
}
