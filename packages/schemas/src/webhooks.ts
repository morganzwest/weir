// Inbound webhooks in the console (T7.7, FR-113, D-13, D-40, D-124, D-165): the create and test
// inputs, the copy of the Developers > Webhooks tab, and the slug the endpoint URL is built from.
// Pure, so the console, core and tests agree.

import { z } from 'zod';
import { HOOK_BODY_MAX_BYTES } from './webchat';

/** The event name rule of FR-113 (as `webhooks_event_name_check`). */
export const WEBHOOK_EVENT_NAME = /^[a-z0-9_]+(\.[a-z0-9_]+)+$/;
/** D-13: URL segment, unique per workspace among endpoints that are not deleted. */
export const WEBHOOK_SLUG = /^[a-z0-9-]{3,40}$/;

/** How many recent deliveries the console lists per endpoint (D-165). */
export const WEBHOOK_RECENT_DELIVERIES = 20;
/** Delivery rows are pruned after this many days (D-165). */
export const WEBHOOK_DELIVERY_RETENTION_DAYS = 7;

/** Copy of the Webhooks tab and its services (prototype gov-pages.md §3.4, D-165). */
export const WEBHOOK_COPY = {
  nameRequired: 'Add a name.',
  nameTooLong: 'Use at most 100 characters.',
  eventInvalid: 'Use a dot separated event name.',
  slugTaken: 'Another webhook in this workspace uses this address. Choose another name.',
  notFound: 'Webhook not found.',
  notActive: 'Enable the webhook before you send a test.',
  channelTest: 'Test a web chat channel from the Playground.',
  payloadInvalid: 'Enter a JSON object.',
  payloadTooLarge: 'The payload is larger than 64 KB.',
  bodyNotObject: 'The body must be a JSON object.',
  inProgress: 'This delivery is already being processed. Try again in a moment.',
} as const;

/**
 * The slug for a new endpoint's name (prototype: `slug(name)`): lower case letters and digits
 * joined by single dashes, at most 40 characters, padded to 3 with `-hook` when shorter.
 */
export function webhookSlug(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return base.length >= 3 ? base : `${base ? `${base}-` : ''}hook`;
}

/** `slug`, or `slug-2` … when taken, kept within 40 characters. */
export function webhookSlugCandidate(slug: string, attempt: number): string {
  if (attempt <= 1) return slug;
  const suffix = `-${attempt}`;
  return `${slug.slice(0, 40 - suffix.length).replace(/-+$/, '')}${suffix}`;
}

export const createWebhookSchema = z.strictObject({
  name: z.string().trim().min(3, WEBHOOK_COPY.nameRequired).max(100, WEBHOOK_COPY.nameTooLong),
  eventName: z
    .string()
    .trim()
    .max(200, WEBHOOK_COPY.eventInvalid)
    .regex(WEBHOOK_EVENT_NAME, WEBHOOK_COPY.eventInvalid),
});
export type CreateWebhookInput = z.input<typeof createWebhookSchema>;

/**
 * A test payload typed in the console (D-40): a JSON object of at most 64 KB. Returns the object
 * or the field message.
 */
export function parseWebhookTestPayload(
  text: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  if (new TextEncoder().encode(text).byteLength > HOOK_BODY_MAX_BYTES) {
    return { ok: false, message: WEBHOOK_COPY.payloadTooLarge };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, message: WEBHOOK_COPY.payloadInvalid };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, message: WEBHOOK_COPY.payloadInvalid };
  }
  return { ok: true, value: value as Record<string, unknown> };
}

/** The signed endpoint's public URL (D-13). */
export function webhookUrl(apiBaseUrl: string, workspaceId: string, slug: string): string {
  return `${apiBaseUrl.replace(/\/+$/, '')}/v1/hooks/${workspaceId}/${slug}`;
}
