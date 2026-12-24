// The console's "Send an event" form (SPEC FR-20, FR-21, prototype main-pages.md §2, D-07). One
// schema for the dialog and the server action: the payload arrives as the JSON text the person
// typed and leaves as the `data` object the gateway publishes. Messages are the prototype's.

import { z } from 'zod';
import { EVENT_NAME_MAX_LENGTH, EVENT_NAME_PATTERN, idempotencyKeySchema } from './event';

export const SEND_EVENT_COPY = {
  nameInvalid: 'Event names are lower case, dot separated, e.g. guest.issue.report',
  nameTooLong: `Event names are at most ${EVENT_NAME_MAX_LENGTH} characters`,
  payloadInvalid: (detail: string) => `Payload is not valid JSON: ${detail}`,
  payloadNotObject: 'Payload must be a JSON object',
} as const;

/** Longest payload text the form accepts; the gateway's own 256 KiB limit applies after parsing. */
const PAYLOAD_TEXT_MAX = 1024 * 1024;

export type ParsedPayload =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string };

/** Parses the payload text: a JSON object, or the message to show under the field. */
export function parseEventPayload(text: string): ParsedPayload {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unexpected input';
    return { ok: false, error: SEND_EVENT_COPY.payloadInvalid(detail) };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: SEND_EVENT_COPY.payloadNotObject };
  }
  return { ok: true, data: value as Record<string, unknown> };
}

export const sendEventFormSchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .regex(EVENT_NAME_PATTERN, SEND_EVENT_COPY.nameInvalid)
      .max(EVENT_NAME_MAX_LENGTH, SEND_EVENT_COPY.nameTooLong),
    payload: z
      .string()
      .max(PAYLOAD_TEXT_MAX, 'Payload must be at most 1 MiB')
      .superRefine((text, ctx) => {
        const parsed = parseEventPayload(text);
        if (!parsed.ok) ctx.addIssue({ code: 'custom', message: parsed.error });
      }),
    idempotencyKey: z
      .string()
      .trim()
      .transform((key) => (key === '' ? undefined : key))
      .pipe(idempotencyKeySchema.optional())
      .optional(),
  })
  .transform((form) => {
    // Checked by the payload refinement above, so this parse succeeds.
    const parsed = parseEventPayload(form.payload);
    return {
      name: form.name,
      data: parsed.ok ? parsed.data : {},
      ...(form.idempotencyKey ? { idempotencyKey: form.idempotencyKey } : {}),
    };
  });

/** What the form sends: the raw field values. */
export type SendEventForm = z.input<typeof sendEventFormSchema>;
/** What the server publishes. */
export type SendEventInput = z.output<typeof sendEventFormSchema>;
