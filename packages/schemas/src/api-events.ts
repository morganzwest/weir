// HTTP API v1 `POST /v1/events` (SPEC §8, FR-20, FR-22, D-87): request body, headers and the 202
// response. The 422 and error responses are problem details (problem-details.ts).

import { z } from 'zod';
import {
  eventCheckSchema,
  eventDataSchema,
  eventNameSchema,
  idempotencyKeySchema,
  typeIdString,
  weirEventSchema,
} from './event';

/** Body of `POST /v1/events`. Unknown fields are refused so typos never pass silently (D-87). */
export const publishEventBodySchema = z.strictObject({
  name: eventNameSchema.describe(
    'Dot-separated event name, for example guest.checkin.early_request',
  ),
  data: eventDataSchema
    .default({})
    .describe('The event data, a JSON object. Validated against the contract when one is attached'),
  correlationId: typeIdString('cor')
    .optional()
    .describe('Joins this event to an existing correlation (cor_…); omit to start a new one'),
  causationId: typeIdString('evt')
    .optional()
    .describe('The event (evt_…) that caused this one, for the causation trace'),
});
export type PublishEventBody = z.output<typeof publishEventBodySchema>;

/**
 * Headers of `POST /v1/events` this route reads (names are lower case in Node). Other headers,
 * including `authorization`, pass through untouched.
 */
export const publishEventHeadersSchema = z.looseObject({
  'idempotency-key': idempotencyKeySchema
    .optional()
    .describe(
      'Send the same key again within the idempotency window (60 minutes by default, set in Guardrails) and the repeat is blocked with 422 and duplicateOf, the first event ID, instead of running twice',
    ),
});

/** A run the event started (FR-23). Items only gain fields as the router lands (T2.3, D-87). */
export const startedRunSchema = z.object({ id: typeIdString('run') });

/** 202 Accepted: the stored event, the runs it started and every check result, in order. */
export const publishEventAcceptedSchema = z.object({
  event: weirEventSchema,
  runs: z.array(startedRunSchema),
  checks: z.array(eventCheckSchema),
});
export type PublishEventAccepted = z.infer<typeof publishEventAcceptedSchema>;
