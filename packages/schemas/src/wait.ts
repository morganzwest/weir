// Wait-for-event (SPEC FR-73, §6.3 wait cfg, §7.3 `wait.timeout`; D-98, D-134): the pure rules
// shared by the engine (parking, the early check, the timeout) and the gateway router (resuming in
// the publish transaction), so both sides compute the same match key from the same input.
//
// A wait matches on `correlationId` (the awaited event is in the run's correlation) or on a path
// in the event data such as `data.workOrderId` (the awaited event carries the same value at that
// path as the run's trigger event). Only text, finite numbers and true or false can match: null,
// objects and arrays match nothing (like condition steps, D-107).

import { z } from 'zod';
import { typeIdString } from './event';
import { lookupSegments, type PathSegment, parsePath } from './flow-path';

/** Longest match key (JSON text of the value) a wait stores; longer values match nothing. */
export const WAIT_KEY_MAX = 500;

/** The match that compares correlation IDs. */
export const WAIT_MATCH_CORRELATION = 'correlationId';

export const WAIT_COPY = {
  log: {
    waiting: (event: string, match: string) =>
      match === WAIT_MATCH_CORRELATION
        ? `Waiting for ${event} in this correlation`
        : `Waiting for ${event} with the same ${match}`,
    received: (event: string, eventId: string) => `Received ${event} (${eventId})`,
    arrivedEarlier: (event: string, eventId: string) =>
      `${event} (${eventId}) arrived before the wait started; continuing`,
  },
  timedOut: (event: string) => `Timed out waiting for ${event}`,
  noKey: (match: string) =>
    `The trigger event has no text, number or true or false value at ${match}, so no event can match this wait.`,
  invalidTimeout: "The wait's timeout can't be read.",
} as const;

/** The segments under `data` of a data-path match, or null (`correlationId` or not a data path). */
export function waitDataPath(match: string): readonly PathSegment[] | null {
  if (match === WAIT_MATCH_CORRELATION) return null;
  const parsed = parsePath(match);
  if (!parsed.ok || parsed.path.root !== 'data' || parsed.path.segments.length === 0) return null;
  return parsed.path.segments;
}

/** The match key of one value: its JSON text for text, finite numbers and booleans, else null. */
export function waitKeyOf(value: unknown): string | null {
  const scalar =
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value));
  if (!scalar) return null;
  const key = JSON.stringify(value);
  return key.length <= WAIT_KEY_MAX ? key : null;
}

/** The event fields a match reads. */
export interface WaitMatchSource {
  readonly correlationId: string;
  readonly data: unknown;
}

/**
 * The key `event` offers to waits matching on `match`: its correlation ID, or the key of the value
 * at the data path. Null when the event cannot match (no usable value, an invalid match).
 */
export function waitKeyFor(match: string, event: WaitMatchSource): string | null {
  if (match === WAIT_MATCH_CORRELATION) return event.correlationId;
  const segments = waitDataPath(match);
  if (!segments) return null;
  const found = lookupSegments(event.data, segments);
  return found.found ? waitKeyOf(found.value) : null;
}

/**
 * `runs.wait_for` of a run parked at a wait step (D-104 fields plus D-134): the awaited event, the
 * match and its key, and when the wait times out. Not strict: a resolution may be attached (D-132).
 */
export const waitingForEventSchema = z.object({
  kind: z.literal('wait'),
  nodeId: z.string().min(1),
  stepId: typeIdString('stp'),
  since: z.string().min(1),
  event: z.string().min(1),
  match: z.string().min(1),
  key: z.string().min(1).max(WAIT_KEY_MAX),
  until: z.string().min(1),
});
export type WaitingForEvent = z.infer<typeof waitingForEventSchema>;

/** Output of a completed wait step: the event that resumed it (templates read `.data.<field>`). */
export interface WaitStepOutput {
  eventId: string;
  event: string;
  correlationId: string;
  receivedAt: string;
  data: unknown;
}

export function waitStepOutput(event: {
  id: string;
  name: string;
  correlationId: string;
  ts: string;
  data: unknown;
}): WaitStepOutput {
  return {
    eventId: event.id,
    event: event.name,
    correlationId: event.correlationId,
    receivedAt: event.ts,
    data: event.data ?? null,
  };
}
