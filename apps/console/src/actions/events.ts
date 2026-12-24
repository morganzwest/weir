'use server';

// Events page server actions (T1.8, SPEC FR-20, FR-25, FR-26, CONVENTIONS §8, D-07, D-08). Each
// re-reads the tenant context from the session (D-88), validates its input with zod and calls a
// core service, which authorises (`events:read` or `events:send`) and runs in withTenant().
// Domain errors become `{ ok: false, error }`; nothing else about them reaches the browser.

import {
  type CausationTrace,
  countEvents,
  countEventsSince,
  type EventCounts,
  type EventDetail,
  type EventListener,
  type EventListItem,
  type EventPage,
  eventPauseCutoff,
  getCausationTrace,
  getEventDetail,
  listEventListeners,
  listEventNames,
  listEvents,
  listNewerEvents,
  replayEvent,
  type SentEvent,
  sendConsoleEvent,
} from '@weir/core';
import {
  type EventCursor,
  eventCursorSchema,
  eventListFiltersSchema,
  isWeirError,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantParams } from '../server/tenant-context';

export type EventsActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'failed';
      error: string;
      fieldErrors?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'events-actions' });

const SOMETHING_WENT_WRONG = 'Something went wrong. Try again in a moment.';

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});
const eventId = z.string().min(1).max(100);
const correlationId = z.string().min(1).max(100);

const listInput = z.strictObject({
  filters: eventListFiltersSchema,
  cursor: eventCursorSchema.nullish(),
  until: eventCursorSchema.nullish(),
});
const newerInput = z.strictObject({ filters: eventListFiltersSchema, after: eventCursorSchema });
const countsInput = z.strictObject({ until: eventCursorSchema.nullish() });

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: Awaited<ReturnType<typeof getTenantContext>>) => Promise<T>,
): Promise<EventsActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  // Redirects to sign-in or answers 404 like the page itself (D-88).
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (error instanceof ValidationFailed) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of error.issues) {
        if (issue.path && !(issue.path in fieldErrors)) fieldErrors[issue.path] = issue.message;
      }
      return { ok: false, code: 'invalid', error: error.detail, fieldErrors };
    }
    if (isWeirError(error)) {
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
      if (error.code === 'forbidden') return { ok: false, code: 'forbidden', error: error.detail };
    }
    logger.error(
      {
        action,
        orgId: ctx.org.id,
        workspaceId: ctx.workspace.id,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'events action failed',
    );
    return { ok: false, code: 'failed', error: SOMETHING_WENT_WRONG };
  }
}

function parsed<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ValidationFailed(
      'The request is not valid.',
      result.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    );
  }
  return result.data;
}

/** One page of the list: the first (no cursor) or the next ("Load more"). */
export async function loadEventsAction(
  params: TenantParams,
  input: unknown,
): Promise<EventsActionResult<EventPage>> {
  return run('load', params, (ctx) => {
    const { filters, cursor, until } = parsed(listInput, input);
    return listEvents(ctx, { filters, cursor: cursor ?? null, until: until ?? null });
  });
}

/** Rows newer than the top of the list, for the live view. */
export async function loadNewerEventsAction(
  params: TenantParams,
  input: unknown,
): Promise<EventsActionResult<{ items: EventListItem[]; more: boolean }>> {
  return run('newer', params, (ctx) => listNewerEvents(ctx, parsed(newerInput, input)));
}

/** Status tab counts (unfiltered, frozen at the pause time while paused). */
export async function eventCountsAction(
  params: TenantParams,
  input: unknown,
): Promise<EventsActionResult<EventCounts>> {
  return run('counts', params, (ctx) => {
    const { until } = parsed(countsInput, input);
    return countEvents(ctx, { until: until ?? null });
  });
}

/**
 * Where pausing cuts the view (D-96): the newest stored event's (ts, id), so the cut-off never
 * depends on the browser's clock.
 */
export async function eventPauseCutoffAction(
  params: TenantParams,
): Promise<EventsActionResult<EventCursor>> {
  return run('pause', params, (ctx) => eventPauseCutoff(ctx));
}

/** Events that arrived after the pause cut-off (the paused banner). */
export async function eventsSinceAction(
  params: TenantParams,
  since: unknown,
): Promise<EventsActionResult<number>> {
  return run('since', params, (ctx) => countEventsSince(ctx, parsed(eventCursorSchema, since)));
}

/** Distinct event names of the workspace (Event name filter, send dialog datalist). */
export async function eventNamesAction(
  params: TenantParams,
): Promise<EventsActionResult<string[]>> {
  return run('names', params, (ctx) => listEventNames(ctx));
}

/** What listens to each event name: the send dialog's live hint (prototype §2). */
export async function eventListenersAction(
  params: TenantParams,
): Promise<EventsActionResult<EventListener[]>> {
  return run('listeners', params, (ctx) => listEventListeners(ctx));
}

/** One event for the sheet. */
export async function eventDetailAction(
  params: TenantParams,
  id: unknown,
): Promise<EventsActionResult<EventDetail>> {
  return run('detail', params, (ctx) => getEventDetail(ctx, parsed(eventId, id)));
}

/**
 * The causation trace of a correlation (T2.9, FR-26, FR-78, D-109), for the event sheet's tab and
 * the run page's card. Needs `events:read` and `runs:read`.
 */
export async function causationTraceAction(
  params: TenantParams,
  id: unknown,
): Promise<EventsActionResult<CausationTrace>> {
  return run('trace', params, (ctx) => getCausationTrace(ctx, parsed(correlationId, id)));
}

/** The send dialog (FR-20, D-07): publishes as the signed-in person. */
export async function sendEventAction(
  params: TenantParams,
  form: unknown,
): Promise<EventsActionResult<SentEvent>> {
  return run('send', params, (ctx) => sendConsoleEvent(ctx, form));
}

/** Replay from the event sheet (FR-25, D-08). */
export async function replayEventAction(
  params: TenantParams,
  id: unknown,
): Promise<EventsActionResult<SentEvent>> {
  return run('replay', params, (ctx) => replayEvent(ctx, parsed(eventId, id)));
}
